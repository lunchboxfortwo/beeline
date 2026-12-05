package app.usebeeline.shadereply

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import com.reactnativecommunity.asyncstorage.ReactDatabaseSupplier
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import kotlinx.coroutines.CompletableDeferred
import org.json.JSONArray
import org.json.JSONException

class AndroidShadeReplyModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("BeelineAndroidShadeReply")

    Function("admitReactSocket") { ShadeReplyAdmission.admitReact() }
    AsyncFunction("awaitShadeReply").Coroutine<Unit> {
      ShadeReplyAdmission.current()?.await()
    }
    AsyncFunction("claim") { key: String ->
      NotificationActionLedger.claim(requireNotNull(appContext.reactContext), key)
    }
  }
}

/** Gives a cold reply one turn on the phone socket before React takes ownership. */
internal object ShadeReplyAdmission {
  private var reactOwnsSocket = false
  private var reply: CompletableDeferred<Unit>? = null

  @Synchronized
  fun begin(): CompletableDeferred<Unit>? {
    if (reactOwnsSocket || reply != null) return null
    return CompletableDeferred<Unit>().also { reply = it }
  }

  @Synchronized
  fun admitReact(): Boolean {
    reactOwnsSocket = true
    return reply == null
  }

  @Synchronized
  fun current(): CompletableDeferred<Unit>? = reply

  @Synchronized
  fun finish(lease: CompletableDeferred<Unit>) {
    check(reply === lease)
    reply = null
    lease.complete(Unit)
  }
}

internal object NotificationActionLedger {
  private const val KEY = "@beeline/push/handled-notification-actions"
  private const val LIMIT = 200
  private const val TABLE = "catalystLocalStorage"

  fun claim(context: Context, key: String): Boolean {
    val db = ReactDatabaseSupplier.getInstance(context).get()
    db.beginTransaction()
    try {
      val keys = db.query(TABLE, arrayOf("value"), "key = ?", arrayOf(KEY), null, null, null).use { rows ->
        if (rows.moveToFirst()) parse(rows.getString(0)) else emptyList()
      }
      if (key in keys) return false
      val values = ContentValues().apply {
        put("key", KEY)
        put("value", JSONArray((keys + key).takeLast(LIMIT)).toString())
      }
      check(db.insertWithOnConflict(TABLE, null, values, SQLiteDatabase.CONFLICT_REPLACE) != -1L)
      db.setTransactionSuccessful()
      return true
    } finally {
      db.endTransaction()
    }
  }

  private fun parse(raw: String): List<String> {
    val items = try {
      JSONArray(raw)
    } catch (_: JSONException) {
      return emptyList()
    }
    return (0 until items.length()).mapNotNull { items.opt(it) as? String }
  }
}
