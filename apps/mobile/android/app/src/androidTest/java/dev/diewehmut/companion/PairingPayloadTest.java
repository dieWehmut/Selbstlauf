package dev.diewehmut.companion;

import static org.junit.Assert.*;

import org.json.JSONObject;
import org.junit.Test;

/** Pure parsing checks with a fixed clock. No network, sockets or live QR required. */
public class PairingPayloadTest {
    private static final long NOW = 1_800_000_000_000L;
    private static final String HEX_64 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    private static int port(String app) {
        switch (app) {
            case "Orchester": return 7337;
            case "Entwurf": return 48124;
            case "Sandkasten": return 18082;
            case "Selbstlauf": return 48921;
            default: throw new AssertionError(app);
        }
    }

    private static String code(String app) {
        switch (app) {
            case "Orchester": return "0123456789ab";
            case "Sandkasten": return HEX_64;
            default: return "012345";
        }
    }

    private static JSONObject payload(String app) throws Exception {
        return new JSONObject().put("v", 1).put("app", app)
            .put("address", "http://192.168.1.2:" + port(app))
            .put("code", code(app)).put("expiresAt", NOW + 60_000);
    }

    private static PairingPayload parse(String app, JSONObject payload) {
        return PairingPayload.parse(payload.toString(), app, NOW);
    }

    private static JSONObject without(String app, String field) throws Exception {
        JSONObject payload = payload(app);
        payload.remove(field);
        return payload;
    }

    private static void assertInvalid(String app, JSONObject payload) {
        assertInvalid(payload.toString(), app);
    }

    private static void assertInvalid(String raw, String app) {
        try {
            PairingPayload.parse(raw, app, NOW);
            fail("expected rejection for app " + app);
        } catch (IllegalArgumentException expected) {
            assertEquals("配对二维码无效", expected.getMessage());
            assertNull(expected.getCause());
        }
    }

    @Test
    public void acceptsTheDocumentedPayloadForEveryApp() throws Exception {
        for (String app : new String[] {"Orchester", "Entwurf", "Sandkasten", "Selbstlauf"}) {
            PairingPayload parsed = parse(app, payload(app));
            assertEquals("http://192.168.1.2:" + port(app), parsed.address);
            assertEquals(code(app), parsed.code);
            assertEquals(NOW + 60_000, parsed.expiresAt);
        }
    }

    @Test
    public void acceptsAllPrivateLanRangesAndEdgeOctets() throws Exception {
        for (String host : new String[] {
            "10.0.0.1", "10.255.255.254", "172.16.0.1", "172.31.255.254", "192.168.0.1", "192.168.255.254"
        }) {
            JSONObject payload = payload("Orchester").put("address", "http://" + host + ":7337");
            assertEquals("http://" + host + ":7337", parse("Orchester", payload).address);
        }
    }

    @Test
    public void publicApiUsesTheWallClock() throws Exception {
        long expiry = System.currentTimeMillis() + 60_000;
        String raw = payload("Orchester").put("expiresAt", expiry).toString();
        assertEquals(expiry, PairingPayload.parse(raw, "Orchester").expiresAt);
        String expired = payload("Orchester").put("expiresAt", System.currentTimeMillis() - 1).toString();
        try {
            PairingPayload.parse(expired, "Orchester");
            fail("expected rejection of an expired payload");
        } catch (IllegalArgumentException expected) {
            assertEquals("配对二维码无效", expected.getMessage());
        }
    }

    @Test
    public void rejectsUnknownAppsAndAppMismatch() throws Exception {
        for (String app : new String[] {"orchester", "Orchester ", "Other", "", null}) {
            assertInvalid(payload("Orchester").toString(), app);
        }
        assertInvalid("Entwurf", payload("Orchester"));
        assertInvalid("Orchester", payload("Entwurf"));
        assertInvalid("Orchester", payload("Orchester").put("app", JSONObject.NULL));
    }

    @Test
    public void rejectsWrongVersionTypes() throws Exception {
        for (Object version : new Object[] {0, 2, "1", 1.5, JSONObject.NULL}) {
            assertInvalid("Orchester", payload("Orchester").put("v", version));
        }
        assertInvalid("Orchester", without("Orchester", "v"));
    }

    @Test
    public void enforcesTheCodeFormatPerApp() throws Exception {
        for (String bad : new String[] {
            "0123456789a", "0123456789abc", "0123456789AB", "0123456789ag", "0123456789ab ", ""
        }) assertInvalid("Orchester", payload("Orchester").put("code", bad));
        for (String bad : new String[] {"01234", "0123456", "01234a", " 012345"}) {
            assertInvalid("Entwurf", payload("Entwurf").put("code", bad));
            assertInvalid("Selbstlauf", payload("Selbstlauf").put("code", bad));
        }
        for (String bad : new String[] {
            HEX_64.substring(1), HEX_64 + "a", HEX_64.toUpperCase(java.util.Locale.ROOT), HEX_64.substring(0, 63) + "g"
        }) assertInvalid("Sandkasten", payload("Sandkasten").put("code", bad));
        assertInvalid("Entwurf", payload("Entwurf").put("code", 123456));
    }

    @Test
    public void rejectsNonPrivateOrNonIpv4Hosts() throws Exception {
        for (String host : new String[] {
            "8.8.8.8", "127.0.0.1", "169.254.1.2", "100.64.1.2", "224.0.0.1", "0.0.0.0",
            "255.255.255.255", "11.0.0.1", "172.15.0.1", "172.32.0.1", "192.169.0.1",
            "example.org", "pc", "[::1]", "10.1", "192.168.01.2", "192.168.1.256", "192.168.1.2."
        }) assertInvalid("Orchester", payload("Orchester").put("address", "http://" + host + ":7337"));
    }

    @Test
    public void rejectsWrongPortsAndUrlExtras() throws Exception {
        for (String address : new String[] {
            "http://192.168.1.2:7338", "http://192.168.1.2:48124", "http://192.168.1.2:07337",
            "http://192.168.1.2", "https://192.168.1.2:7337", "HTTP://192.168.1.2:7337",
            "http://user@192.168.1.2:7337", "http://user:pw@192.168.1.2:7337",
            "http://192.168.1.2:7337/", "http://192.168.1.2:7337/path",
            "http://192.168.1.2:7337?x=1", "http://192.168.1.2:7337#f",
            " http://192.168.1.2:7337", "http://192.168.1.2:7337 "
        }) assertInvalid("Orchester", payload("Orchester").put("address", address));
        assertInvalid("Orchester", payload("Orchester").put("address", 123));
    }

    @Test
    public void rejectsUnknownMissingOrMistypedFields() throws Exception {
        assertInvalid("Orchester", payload("Orchester").put("extra", 1));
        for (String field : new String[] {"v", "app", "address", "code", "expiresAt"}) {
            assertInvalid("Orchester", without("Orchester", field));
        }
        assertInvalid("Orchester", payload("Orchester").put("expiresAt", Long.toString(NOW + 60_000)));
        assertInvalid("Orchester", payload("Orchester").put("expiresAt", JSONObject.NULL));
    }

    @Test
    public void rejectsExpiredOrMoreThanElevenMinutesAhead() throws Exception {
        for (long expiry : new long[] {NOW - 1, NOW, NOW + 660_001, Long.MAX_VALUE}) {
            assertInvalid("Orchester", payload("Orchester").put("expiresAt", expiry));
        }
        assertEquals(NOW + 1, parse("Orchester", payload("Orchester").put("expiresAt", NOW + 1)).expiresAt);
        assertEquals(NOW + 660_000,
            parse("Orchester", payload("Orchester").put("expiresAt", NOW + 660_000)).expiresAt);
    }

    @Test
    public void enforcesTheOneKilobyteLimitAndStrictJson() throws Exception {
        String valid = payload("Orchester").toString();
        String spaces = new String(new char[1024 - valid.length()]).replace('\0', ' ');
        assertEquals(valid.length() + spaces.length(), 1024);
        assertEquals(code("Orchester"), PairingPayload.parse(valid + spaces, "Orchester", NOW).code);
        assertInvalid(valid + spaces + " ", "Orchester");
        assertInvalid(valid + "{}", "Orchester");
        assertInvalid(valid + " " + valid, "Orchester");
        for (String raw : new String[] {null, "", "not json", "[1]", "\"str\"", "123", "{"}) {
            assertInvalid(raw, "Orchester");
        }
        StringBuilder big = new StringBuilder(valid);
        while (big.length() <= 1024) big.append(' ');
        assertInvalid(big.toString(), "Orchester");
        // Under 1024 chars but over 1024 UTF-8 bytes. The byte budget must reject this too.
        String wide = new String(new char[506]).replace('\0', '中');
        assertInvalid(payload("Orchester").put("code", wide).toString(), "Orchester");
    }

    @Test
    public void failureMessagesNeverEchoTheInput() throws Exception {
        String secret = "SECRET-TOKEN-XYZ";
        String[] raws = {
            payload("Orchester").put("code", secret).toString(),
            payload("Orchester").put("address", "http://" + secret + ":7337").toString(),
            payload("Orchester").put("leak", secret).toString(),
            "{" + secret,
            payload("Orchester").put("expiresAt", 0) + secret
        };
        for (String raw : raws) {
            try {
                PairingPayload.parse(raw, "Orchester", NOW);
                fail("expected rejection");
            } catch (IllegalArgumentException expected) {
                assertFalse(expected.getMessage().contains(secret));
                assertFalse(expected.toString().contains(secret));
                assertNull(expected.getCause());
                assertEquals("配对二维码无效", expected.getMessage());
            }
        }
    }
}
