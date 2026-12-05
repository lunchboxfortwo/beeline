package app.usebeeline.shadereply

import android.content.Context
import android.security.NetworkSecurityPolicy
import android.util.Base64
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import org.json.JSONObject
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec

internal data class ShadeReplyAccess(val liveUrl: HttpUrl, val token: String) {
  companion object {
    private const val AES = "AES/GCM/NoPadding"
    private const val KEYCHAIN = "key_v1"

    fun read(context: Context): ShadeReplyAccess? {
      val preferences = context.getSharedPreferences("SecureStore", Context.MODE_PRIVATE)
      val keys = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

      // Read the React session's default Expo SecureStore entries without
      // changing them. Legacy, locked, expired and partial sessions use JS.
      fun readEntry(name: String): String? {
        val encrypted = preferences.getString("$KEYCHAIN-$name", null)
          ?: preferences.getString(name, null) ?: return null
        val item = JSONObject(encrypted)
        if (item.optString("scheme") != "aes" || item.optBoolean("requireAuthentication")) return null
        val suffix = if (item.optBoolean("usesKeystoreSuffix")) ":keystoreUnauthenticated" else ""
        val key = keys.getKey("$AES:$KEYCHAIN$suffix", null) ?: return null
        val cipher = Cipher.getInstance(AES)
        val iv = Base64.decode(item.getString("iv"), Base64.DEFAULT)
        cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(item.getInt("tlen"), iv))
        return cipher.doFinal(Base64.decode(item.getString("ct"), Base64.DEFAULT)).toString(Charsets.UTF_8)
      }

      val identity = readEntry("buzzy.monolith.identity.v1") ?: return null
      val access = JSONObject(readEntry("buzzy.monolith.access.v1") ?: return null)
      if (identity.isEmpty() || identity != access.opt("identityId")) return null
      val expiresAt = access.opt("expiresAt") as? Number ?: return null
      if (expiresAt.toLong() <= System.currentTimeMillis() + 30_000L) return null
      val token = (access.opt("token") as? String)?.takeIf { it.isNotEmpty() } ?: return null
      val origin = (access.opt("server") as? String)?.toHttpUrlOrNull() ?: return null
      if (origin.username.isNotEmpty() || origin.password.isNotEmpty() || origin.query != null || origin.fragment != null) return null
      if (!origin.isHttps && !NetworkSecurityPolicy.getInstance().isCleartextTrafficPermitted(origin.host)) return null
      return ShadeReplyAccess(origin.newBuilder().addPathSegments("v1/phone/live").build(), token)
    }
  }
}
