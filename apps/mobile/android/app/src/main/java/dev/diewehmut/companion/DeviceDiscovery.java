package dev.diewehmut.companion;

import android.content.Context;
import android.content.SharedPreferences;
import android.net.ConnectivityManager;
import android.net.LinkAddress;
import android.net.LinkProperties;
import android.net.Network;
import android.net.NetworkCapabilities;
import java.io.IOException;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.SocketTimeoutException;
import java.net.UnknownHostException;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.Executor;
import java.util.concurrent.SynchronousQueue;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import org.json.JSONTokener;

/** One foreground discovery round. Call find on a worker thread. */
public final class DeviceDiscovery {
    private static final String SERVICE = "orchester-lan";
    private static final int UDP_PORT = 48777;
    private static final int MAX_REPLY = 1024;
    private static final String HUB = "orchester-hub";
    private static final Pattern HINT = Pattern.compile("(?:http://)?([a-z0-9.-]{1,253})(?::([0-9]{1,5}))?/?");
    private static final String LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
    private static final Pattern MAGIC_DNS = Pattern.compile(LABEL + "(?:(?:\\." + LABEL + ")*\\.ts\\.net)?");
    private static final Pattern UNSAFE_NAME = Pattern.compile("[\\p{Cc}\\p{Zl}\\p{Zp}\u202a-\u202e\u2066-\u2069]");

    // DNS may outlive a refresh. Bound outstanding lookups and never queue stale ones.
    private static final Executor DNS = new ThreadPoolExecutor(0, 2, 5, TimeUnit.SECONDS,
        new SynchronousQueue<>(), new ThreadPoolExecutor.DiscardPolicy());

    private final String repo;
    private final int port;
    private final String nonce = UUID.randomUUID().toString().replace("-", "");
    private final Map<InetAddress, JSONObject> devices = new LinkedHashMap<>();

    DeviceDiscovery(String repo) {
        this.repo = repo;
        switch (repo) {
            case "Orchester": port = 7337; break;
            case "Sandkasten": port = 18082; break;
            case "Entwurf": port = 48124; break;
            case "Selbstlauf": port = 48921; break;
            default: throw new IllegalArgumentException("不支持的应用");
        }
    }

    public static JSONArray find(Context ctx, String repo, String hint) throws Exception {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(2);
        DeviceDiscovery round = new DeviceDiscovery(repo);
        SharedPreferences prefs = ctx.getSharedPreferences("companion.discovery", Context.MODE_PRIVATE);
        boolean manual = hint != null && !hint.trim().isEmpty();
        String host = parseHint(manual ? hint : prefs.getString(repo, null));
        InetAddress target = round.discover(ctx, host, deadline);
        if (manual && target != null && round.devices.containsKey(target)) {
            prefs.edit().putString(repo, host).apply();
        }
        return round.results();
    }

    private InetAddress discover(Context ctx, String host, long deadline) throws JSONException {
        byte[] query = request();
        InetAddress literal = ipv4(host);
        CompletableFuture<InetAddress> lookup = host != null && literal == null
            ? resolve(host) : CompletableFuture.completedFuture(literal);
        CompletableFuture<InetAddress> hub = HUB.equals(host) ? lookup : resolve(HUB);
        List<DatagramSocket> sockets = new ArrayList<>();
        try {
            // Keep the OS default route (including VPN) for MagicDNS and Tailscale.
            DatagramSocket routed = new DatagramSocket();
            sockets.add(routed);
            Set<InetAddress> sent = new HashSet<>();
            if (broadcast(ctx, sockets, query, literal)) sent.add(literal);
            listen(sockets, deadline, () -> {
                InetAddress target = lookup.getNow(null);
                InetAddress hubAddress = hub.getNow(null);
                if (target != null && sent.add(target)) send(routed, query, target);
                if (hubAddress != null && sent.add(hubAddress)) send(routed, query, hubAddress);
            });
        } catch (IOException | SecurityException unavailable) {
            // No usable route or network access was denied.
        } finally {
            for (DatagramSocket socket : sockets) socket.close();
        }
        return lookup.getNow(null);
    }

    void listen(List<DatagramSocket> sockets, long deadline, Runnable sendResolved) {
        byte[] buffer = new byte[MAX_REPLY + 1];
        DatagramPacket packet = new DatagramPacket(buffer, buffer.length);
        while (!sockets.isEmpty() && !Thread.currentThread().isInterrupted()) {
            for (Iterator<DatagramSocket> it = sockets.iterator(); it.hasNext();) {
                long remaining = deadline - System.nanoTime();
                if (remaining <= 0) return;
                sendResolved.run();
                DatagramSocket socket = it.next();
                try {
                    socket.setSoTimeout((int) Math.min(80, TimeUnit.NANOSECONDS.toMillis(remaining) + 1));
                    packet.setLength(buffer.length);
                    socket.receive(packet);
                    accept(packet);
                } catch (SocketTimeoutException next) {
                    // Check other networks and newly resolved names against the same deadline.
                } catch (IOException | SecurityException unavailable) {
                    socket.close();
                    it.remove();
                }
            }
        }
    }

    // A one-shot snapshot avoids retaining callbacks or a Context between foreground refreshes.
    @SuppressWarnings("deprecation")
    private static boolean broadcast(Context ctx, List<DatagramSocket> sockets, byte[] query, InetAddress literal) {
        ConnectivityManager manager;
        Network[] networks;
        try {
            manager = ctx.getSystemService(ConnectivityManager.class);
            if (manager == null) return false;
            networks = manager.getAllNetworks();
        } catch (RuntimeException unavailable) {
            return false;
        }
        boolean sentLiteral = false;
        for (Network network : networks) {
            try {
                NetworkCapabilities caps = manager.getNetworkCapabilities(network);
                if (caps == null || caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)
                    || !(caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)
                        || caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET))) continue;

                DatagramSocket socket = new DatagramSocket();
                try {
                    network.bindSocket(socket);
                    sockets.add(socket);
                } catch (IOException | RuntimeException bindFailed) {
                    socket.close();
                    socket = sockets.get(0); // Fall back to the default route.
                }
                socket.setBroadcast(true);
                send(socket, query, InetAddress.getByAddress(new byte[] {-1, -1, -1, -1}));
                if (literal != null && literal.isSiteLocalAddress()) sentLiteral |= send(socket, query, literal);
                LinkProperties links = manager.getLinkProperties(network);
                if (links == null) continue;
                Set<InetAddress> destinations = new HashSet<>();
                for (LinkAddress link : links.getLinkAddresses()) {
                    InetAddress address = directedBroadcast(link.getAddress(), link.getPrefixLength());
                    if (address != null && destinations.add(address)) send(socket, query, address);
                }
            } catch (IOException | RuntimeException unavailable) {
                // A network may disappear after enumeration. Continue with the other routes.
            }
        }
        return sentLiteral;
    }

    static InetAddress directedBroadcast(InetAddress address, int prefix) throws UnknownHostException {
        if (!(address instanceof Inet4Address) || prefix < 1 || prefix > 30) return null;
        ByteBuffer ip = ByteBuffer.wrap(address.getAddress());
        ip.putInt(0, ip.getInt(0) | (-1 >>> prefix));
        return InetAddress.getByAddress(ip.array());
    }

    private static boolean send(DatagramSocket socket, byte[] query, InetAddress address) {
        try {
            socket.send(new DatagramPacket(query, query.length, address, UDP_PORT));
            return true;
        } catch (IOException | SecurityException unavailable) {
            // A denied broadcast must not prevent directed discovery.
            return false;
        }
    }

    static String parseHint(String input) {
        if (input == null) return null;
        Matcher match = HINT.matcher(input.trim().toLowerCase(Locale.ROOT));
        if (!match.matches()) return null;
        if (match.group(2) != null) {
            int port = Integer.parseInt(match.group(2));
            if (port < 1 || port > 65535) return null;
        }
        String host = match.group(1);
        if (host.matches("[0-9.]+")) {
            InetAddress literal = ipv4(host);
            return allowed(literal) ? literal.getHostAddress() : null;
        }
        if (host.endsWith(".")) host = host.substring(0, host.length() - 1);
        return MAGIC_DNS.matcher(host).matches() ? host : null;
    }

    // Parse dotted decimals without DNS, shortened forms, or octal interpretation.
    private static InetAddress ipv4(String host) {
        if (host == null || !host.matches("[0-9]{1,3}(?:\\.[0-9]{1,3}){3}")) return null;
        String[] parts = host.split("\\.");
        byte[] bytes = new byte[4];
        for (int i = 0; i < 4; i++) {
            int value = Integer.parseInt(parts[i]);
            if (value > 255 || parts[i].length() > 1 && parts[i].startsWith("0")) return null;
            bytes[i] = (byte) value;
        }
        try {
            return InetAddress.getByAddress(bytes);
        } catch (UnknownHostException impossible) {
            throw new AssertionError(impossible);
        }
    }

    private static CompletableFuture<InetAddress> resolve(String host) {
        return CompletableFuture.supplyAsync(() -> {
            try {
                for (InetAddress address : InetAddress.getAllByName(host)) {
                    if (tailscale(address)) return address;
                }
            } catch (UnknownHostException | RuntimeException unavailable) {
                // MagicDNS is optional.
            }
            return null;
        }, DNS);
    }

    static boolean tailscale(InetAddress address) {
        if (!(address instanceof Inet4Address)) return false;
        byte[] bytes = address.getAddress();
        return bytes[0] == 100 && (bytes[1] & 0xc0) == 0x40;
    }

    private static boolean allowed(InetAddress address) {
        return address instanceof Inet4Address && (address.isSiteLocalAddress() || tailscale(address));
    }

    byte[] request() throws JSONException {
        return new JSONObject().put("service", SERVICE).put("version", 1).put("app", repo)
            .put("nonce", nonce).toString().getBytes(StandardCharsets.UTF_8);
    }

    void accept(DatagramPacket packet) {
        InetAddress source = packet.getAddress();
        if (packet.getPort() != UDP_PORT || !allowed(source) || devices.containsKey(source)
            || packet.getLength() > MAX_REPLY) return;
        try {
            ByteBuffer bytes = ByteBuffer.wrap(packet.getData(), packet.getOffset(), packet.getLength());
            JSONTokener json = new JSONTokener(StandardCharsets.UTF_8.newDecoder().decode(bytes).toString());
            JSONObject reply = new JSONObject(json);
            if (json.nextClean() != 0 || !SERVICE.equals(reply.opt("service"))
                || !Integer.valueOf(1).equals(reply.opt("version")) || !repo.equals(reply.opt("app"))
                || !nonce.equals(reply.opt("nonce")) || !Integer.valueOf(port).equals(reply.opt("port"))
                || !(reply.opt("name") instanceof String)) return;
            String name = reply.getString("name");
            if (name.trim().isEmpty() || name.length() > 128 || UNSAFE_NAME.matcher(name).find()) return;
            devices.put(source, new JSONObject().put("name", name.trim())
                .put("address", "http://" + source.getHostAddress() + ":" + port)
                .put("network", tailscale(source) ? "Tailscale" : "局域网"));
        } catch (IOException | JSONException malformed) {
            // Ignore this datagram and continue listening.
        }
    }

    JSONArray results() {
        return new JSONArray(devices.values());
    }
}
