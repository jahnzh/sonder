import java.io.InputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Properties;

/** Read the existing Gradle signing properties without putting passwords in argv. */
class AndroidReleaseSign {
    public static void main(String[] args) throws Exception {
        if (args.length != 4) throw new IllegalArgumentException("Expected apksigner, properties, input and output");
        Path propertiesPath = Path.of(args[1]).toAbsolutePath();
        Properties properties = new Properties();
        try (InputStream input = Files.newInputStream(propertiesPath)) { properties.load(input); }
        String storeFile = required(properties, "storeFile");
        Path store = Path.of(storeFile);
        if (!store.isAbsolute()) store = propertiesPath.getParent().resolve(store).normalize();
        String storePassword = required(properties, "storePassword");
        String keyPassword = properties.getProperty("keyPassword", storePassword);
        String alias = required(properties, "keyAlias");

        ProcessBuilder signer = new ProcessBuilder(args[0], "sign", "--ks", store.toString(),
                "--ks-key-alias", alias, "--ks-pass", "env:SONDER_SIGN_STORE_PASSWORD",
                "--key-pass", "env:SONDER_SIGN_KEY_PASSWORD", "--out", args[3], args[2]);
        signer.environment().put("SONDER_SIGN_STORE_PASSWORD", storePassword);
        signer.environment().put("SONDER_SIGN_KEY_PASSWORD", keyPassword);
        signer.inheritIO();
        int result = signer.start().waitFor();
        if (result != 0) System.exit(result);
    }

    private static String required(Properties properties, String key) {
        String value = properties.getProperty(key);
        if (value == null || value.isEmpty()) throw new IllegalArgumentException("Missing signing property: " + key);
        return value;
    }
}
