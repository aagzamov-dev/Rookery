package app.rookery.mobile

import android.app.Activity
import android.content.Intent
import android.content.IntentFilter
import android.hardware.biometrics.BiometricPrompt
import android.os.Build
import android.os.CancellationSignal
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import androidx.activity.result.ActivityResult
import app.tauri.annotation.ActivityCallback
import java.io.File
import java.security.KeyStore
import java.util.UUID
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.webkit.WebView
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import android.os.BatteryManager
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.Plugin

@TauriPlugin
class DevicePlugin(private val activity: Activity) : Plugin(activity) {
    override fun load(webView: WebView) {
        // Edge-to-edge leaves the keyboard over the WebView. Resize its parent
        // so xterm fits the actual space above the keyboard, including on rotation.
        val content = activity.findViewById<android.view.View>(android.R.id.content)
        content.setBackgroundColor(android.graphics.Color.rgb(27, 34, 48))
        androidx.core.view.WindowCompat.getInsetsController(activity.window, content).apply {
            isAppearanceLightStatusBars = false
            isAppearanceLightNavigationBars = false
        }
        var imeVisible = false
        ViewCompat.setOnApplyWindowInsetsListener(content) { view, insets ->
            // Android Back can dismiss the IME without blurring the WebView input.
            val visible = insets.isVisible(WindowInsetsCompat.Type.ime())
            if (visible != imeVisible) {
                imeVisible = visible
                webView.evaluateJavascript("document.documentElement.dataset.imeVisible = '$visible'", null)
            }
            val edges = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or
                    WindowInsetsCompat.Type.ime()
            )
            view.setPadding(edges.left, edges.top, edges.right, edges.bottom)
            insets.inset(edges.left, edges.top, edges.right, edges.bottom)
        }
        ViewCompat.requestApplyInsets(content)
    }

    private val updating = java.util.concurrent.atomic.AtomicBoolean()

    @Command
    fun installUpdate(invoke: Invoke) {
        val version = invoke.getArgs().optString("version")
        val digest = invoke.getArgs().optString("digest")
        if (invoke.isContextual || !version.matches(Regex("""\d{1,3}\.\d{1,3}\.\d{1,3}(-beta)?""")) ||
            !digest.matches(Regex("[a-f0-9]{64}"))) return invoke.reject("Invalid release")
        if (Build.VERSION.SDK_INT >= 26 && !activity.packageManager.canRequestPackageInstalls()) {
            try {
                activity.startActivity(Intent(android.provider.Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    android.net.Uri.parse("package:" + activity.packageName)))
                invoke.resolveObject("permission")
            } catch (_: Exception) { invoke.reject("Cannot open installation settings") }
            return
        }
        if (!updating.compareAndSet(false, true)) return invoke.reject("Update in progress")
        Thread {
            val file = File(activity.cacheDir, "rookery-update.apk")
            try {
                val url = java.net.URL("https://github.com/aagzamov-dev/Rookery/releases/download/android-v$version/Rookery-arm64.apk")
                val conn = url.openConnection() as javax.net.ssl.HttpsURLConnection
                val hash = java.security.MessageDigest.getInstance("SHA-256")
                try {
                    conn.connectTimeout = 15000
                    conn.readTimeout = 30000
                    check(conn.responseCode == 200)
                    conn.inputStream.use { input ->
                        file.outputStream().use { out ->
                            val buffer = ByteArray(65536)
                            var total = 0
                            while (true) {
                                val n = input.read(buffer)
                                if (n < 0) break
                                total += n
                                check(total <= 128 * 1024 * 1024)
                                hash.update(buffer, 0, n)
                                out.write(buffer, 0, n)
                            }
                        }
                    }
                } finally { conn.disconnect() }
                check(hash.digest().joinToString("") { "%02x".format(it) } == digest)
                verifyUpdate(file, version)
                val uri = androidx.core.content.FileProvider.getUriForFile(activity, activity.packageName + ".fileprovider", file)
                val install = Intent(Intent.ACTION_VIEW).setDataAndType(uri,"application/vnd.android.package-archive")
                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                activity.runOnUiThread {
                    try {
                        check(activity.hasWindowFocus())
                        activity.startActivity(install)
                        invoke.resolveObject("installer")
                    } catch (_: Exception) {
                        file.delete()
                        invoke.reject("Cannot open installer")
                    } finally { updating.set(false) }
                }
            } catch (_: Exception) {
                file.delete()
                updating.set(false)
                invoke.reject("Could not verify update")
            }
        }.start()
    }

    @Suppress("DEPRECATION")
    private fun verifyUpdate(file: File, version: String) {
        val pm = activity.packageManager
        val flags = if (Build.VERSION.SDK_INT >= 28) android.content.pm.PackageManager.GET_SIGNING_CERTIFICATES
            else android.content.pm.PackageManager.GET_SIGNATURES
        val installed = pm.getPackageInfo(activity.packageName, flags)
        val next = checkNotNull(pm.getPackageArchiveInfo(file.path, flags))
        check(next.packageName == activity.packageName && next.versionName == version)
        check(androidx.core.content.pm.PackageInfoCompat.getLongVersionCode(next) >
            androidx.core.content.pm.PackageInfoCompat.getLongVersionCode(installed))
        fun signer(info: android.content.pm.PackageInfo) = if (Build.VERSION.SDK_INT >= 28)
            checkNotNull(info.signingInfo).apkContentsSigners.single()
            else checkNotNull(info.signatures).single()
        check(signer(next) == signer(installed))
    }

    @Command
    fun conditions(invoke: Invoke) {
        val manager = activity.getSystemService(ConnectivityManager::class.java)
        val network = manager?.activeNetwork?.let { manager.getNetworkCapabilities(it) }
        val battery = activity.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
        val raw = battery?.getIntExtra(BatteryManager.EXTRA_LEVEL, -1) ?: -1
        val scale = battery?.getIntExtra(BatteryManager.EXTRA_SCALE, -1) ?: -1
        val level = if (scale > 0 && raw in 0..scale) raw * 100 / scale else null
        invoke.resolveObject(mapOf(
            "battery" to level,
            "wifi" to (network?.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) == true)
        ))
    }

    private val prefs = activity.getSharedPreferences("unlock", Activity.MODE_PRIVATE)
    private val store by lazy { KeyStore.getInstance("AndroidKeyStore").apply { load(null) } }
    private var prompt: CancellationSignal? = null

    private fun cipher(alias: String, encrypted: ByteArray?, biometric: Boolean): Cipher {
        val key = store.getKey(alias, null) as? SecretKey ?: run {
            check(encrypted == null)
            val spec = KeyGenParameterSpec.Builder(alias,
                KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .setUserAuthenticationRequired(biometric)
            if (biometric) {
                spec.setInvalidatedByBiometricEnrollment(true)
                if (Build.VERSION.SDK_INT >= 30) {
                    spec.setUserAuthenticationParameters(0, KeyProperties.AUTH_BIOMETRIC_STRONG)
                }
            }
            KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").run {
                init(spec.build())
                generateKey()
            }
        }
        return Cipher.getInstance("AES/GCM/NoPadding").apply {
            if (encrypted == null) init(Cipher.ENCRYPT_MODE, key)
            else init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, encrypted, 0, 12))
        }
    }

    private fun read(alias: String) = prefs.getString(alias, null)?.let { Base64.decode(it, Base64.NO_WRAP) }

    private fun write(alias: String, cipher: Cipher, value: String) {
        val sealed = cipher.iv + cipher.doFinal(value.toByteArray())
        check(prefs.edit().putString(alias, Base64.encodeToString(sealed, Base64.NO_WRAP)).commit())
    }

    private fun remove(alias: String) {
        store.deleteEntry(alias)
        check(prefs.edit().remove(alias).commit())
    }

    @Command
    fun readPin(invoke: Invoke) {
        try {
            check(!invoke.isContextual)
            val alias = "pin-" + invoke.getArgs().getString("id")
            val data = read(alias) ?: return invoke.resolve()
            invoke.resolveObject(String(cipher(alias, data, false).doFinal(data, 12, data.size - 12)))
        } catch (_: Exception) { invoke.reject("PIN unavailable") }
    }

    @Command
    fun writePin(invoke: Invoke) {
        try {
            check(!invoke.isContextual)
            val args = invoke.getArgs()
            val alias = "pin-" + args.getString("id")
            if (args.has("value")) write(alias, cipher(alias, null, false), args.getString("value"))
            else remove(alias)
            invoke.resolve()
        } catch (_: Exception) { invoke.reject("PIN storage unavailable") }
    }

    @Command
    fun biometric(invoke: Invoke) {
        if (Build.VERSION.SDK_INT < 28 || invoke.isContextual) return invoke.reject("Biometrics unavailable")
        val args = invoke.getArgs()
        val alias = "bio-" + args.getString("id")
        val action = args.getString("action")
        try {
            if (action == "status") return invoke.resolveObject(prefs.contains(alias))
            if (action == "disable") {
                remove(alias)
                return invoke.resolveObject(false)
            }
            check(prompt == null)
            val enrolling = action == "enable"
            if (enrolling) remove(alias)
            val data = if (enrolling) null else checkNotNull(read(alias))
            val crypto = BiometricPrompt.CryptoObject(cipher(alias, data, true))
            val dialog = BiometricPrompt.Builder(activity)
                .setTitle(if (enrolling) "Enable biometric unlock" else "Unlock Rookery")
                .setNegativeButton("Cancel", activity.mainExecutor) { _, _ ->
                    prompt = null
                    invoke.reject("Cancelled")
                }.build()
            val signal = CancellationSignal()
            prompt = signal
            dialog.authenticate(crypto, signal, activity.mainExecutor, object : BiometricPrompt.AuthenticationCallback() {
                override fun onAuthenticationError(code: Int, reason: CharSequence) {
                    if (prompt !== signal) return
                    prompt = null
                    invoke.reject("Authentication cancelled")
                }
                override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                    if (prompt !== signal) return
                    prompt = null
                    try {
                        val authorized = checkNotNull(result.cryptoObject?.cipher)
                        if (data == null) {
                            write(alias, authorized, args.getString("key"))
                            invoke.resolveObject(true)
                        } else {
                            invoke.resolveObject(String(authorized.doFinal(data, 12, data.size - 12)))
                        }
                    } catch (_: Exception) { invoke.reject("Use master password") }
                }
            })
        } catch (_: Exception) {
            prompt = null
            invoke.reject("Use master password")
        }
    }

    override fun onStop(activity: androidx.appcompat.app.AppCompatActivity) { prompt?.cancel() }

    @Command
    fun pickBackup(invoke: Invoke) {
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*")
        startActivityForResult(invoke, intent, "picked")
    }

    @ActivityCallback
    fun picked(invoke: Invoke, result: ActivityResult) {
        val uri = result.data?.data
        if (result.resultCode != Activity.RESULT_OK || uri?.scheme != "content") return invoke.reject("Cancelled")
        Thread {
            val id = UUID.randomUUID().toString()
            val file = File(activity.cacheDir, "transfer-$id")
            try {
                checkNotNull(activity.contentResolver.openInputStream(uri)).use { input ->
                    file.outputStream().use { out ->
                        val buffer = ByteArray(65536)
                        var total = 0
                        while (true) {
                            val n = input.read(buffer)
                            if (n < 0) break
                            total += n
                            check(total <= 64 * 1024 * 1024)
                            out.write(buffer, 0, n)
                        }
                    }
                }
                invoke.resolveObject(id)
            } catch (_: Exception) {
                file.delete()
                invoke.reject("Cannot read backup")
            }
        }.start()
    }

    @Command
    fun saveBackup(invoke: Invoke) {
        val intent = Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
            .setType("application/octet-stream").putExtra(Intent.EXTRA_TITLE, "rookery-phone.rookerybackup")
        startActivityForResult(invoke, intent, "saved")
    }

    @ActivityCallback
    fun saved(invoke: Invoke, result: ActivityResult) {
        val uri = result.data?.data
        if (result.resultCode != Activity.RESULT_OK || uri?.scheme != "content") return invoke.reject("Cancelled")
        Thread {
            try {
                val id = UUID.fromString(invoke.getArgs().getString("id"))
                File(activity.cacheDir, "transfer-$id").inputStream().use { input ->
                    checkNotNull(activity.contentResolver.openOutputStream(uri, "wt")).use { input.copyTo(it) }
                }
                invoke.resolve()
            } catch (_: Exception) { invoke.reject("Cannot save backup") }
        }.start()
    }
}
