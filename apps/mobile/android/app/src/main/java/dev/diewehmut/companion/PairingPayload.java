package dev.diewehmut.companion;

import java.nio.charset.StandardCharsets;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.json.JSONException;
import org.json.JSONObject;
import org.json.JSONTokener;

/**
 * One pairing QR payload in the fixed v1 JSON format. The computer shows the QR locally on
 * demand, and the scanner must confirm the address explicitly before connecting. Parsing only
 * validates the payload. Nothing is logged, and every failure throws the same
 * IllegalArgumentException whose message and cause never include the input.
 */
public final class PairingPayload {
    private static final int MAX_INPUT = 1024;
    private static final long MAX_AHEAD = 11 * 60 * 1000L;
    private static final Pattern ADDRESS = Pattern.compile(
        "http://([0-9]{1,3})\\.([0-9]{1,3})\\.([0-9]{1,3})\\.([0-9]{1,3}):([0-9]{1,5})");
    private static final Pattern HEX_12 = Pattern.compile("[0-9a-f]{12}");
    private static final Pattern DIGITS_6 = Pattern.compile("[0-9]{6}");
    private static final Pattern HEX_64 = Pattern.compile("[0-9a-f]{64}");

    public final String address;
    public final String code;
    public final long expiresAt;

    private PairingPayload(String address, String code, long expiresAt) {
        this.address = address;
        this.code = code;
        this.expiresAt = expiresAt;
    }

    public static PairingPayload parse(String raw, String app) {
        return parse(raw, app, System.currentTimeMillis());
    }

    static PairingPayload parse(String raw, String app, long now) {
        int port;
        Pattern codeFormat;
        switch (app == null ? "" : app) {
            case "Orchester": port = 7337; codeFormat = HEX_12; break;
            case "Entwurf": port = 48124; codeFormat = DIGITS_6; break;
            case "Sandkasten": port = 18082; codeFormat = HEX_64; break;
            case "Selbstlauf": port = 48921; codeFormat = DIGITS_6; break;
            default: throw invalid();
        }
        if (raw == null || raw.length() > MAX_INPUT
            || raw.getBytes(StandardCharsets.UTF_8).length > MAX_INPUT) throw invalid();
        JSONObject payload;
        try {
            JSONTokener json = new JSONTokener(raw);
            payload = new JSONObject(json);
            if (json.nextClean() != 0) throw invalid();
        } catch (JSONException malformed) {
            // The cause is dropped because its message may quote parts of the input.
            throw invalid();
        }
        // Exactly the five known fields. Unknown or missing fields fail here or below.
        if (payload.length() != 5 || !Integer.valueOf(1).equals(payload.opt("v"))
            || !app.equals(payload.opt("app"))) throw invalid();
        Object addressValue = payload.opt("address");
        Object codeValue = payload.opt("code");
        Object expiryValue = payload.opt("expiresAt");
        if (!(addressValue instanceof String) || !(codeValue instanceof String)
            || (!(expiryValue instanceof Integer) && !(expiryValue instanceof Long))) throw invalid();
        String address = (String) addressValue;
        Matcher host = ADDRESS.matcher(address);
        // The anchored pattern rejects domains, userinfo, paths, queries and fragments. The
        // port must match the canonical digits of the app port, so leading zeros fail too.
        if (!host.matches() || !host.group(5).equals(Integer.toString(port))) throw invalid();
        int[] octets = new int[4];
        for (int i = 0; i < 4; i++) {
            String part = host.group(i + 1);
            if (part.length() > 1 && part.charAt(0) == '0') throw invalid();
            octets[i] = Integer.parseInt(part);
            if (octets[i] > 255) throw invalid();
        }
        // RFC 1918 private LAN ranges only.
        if (octets[0] != 10 && !(octets[0] == 172 && octets[1] >= 16 && octets[1] <= 31)
            && !(octets[0] == 192 && octets[1] == 168)) throw invalid();
        String code = (String) codeValue;
        if (!codeFormat.matcher(code).matches()) throw invalid();
        long expiresAt = ((Number) expiryValue).longValue();
        if (expiresAt <= now || expiresAt - now > MAX_AHEAD) throw invalid();
        return new PairingPayload(address, code, expiresAt);
    }

    private static IllegalArgumentException invalid() {
        return new IllegalArgumentException("配对二维码无效");
    }
}
