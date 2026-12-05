package app.usebeeline.shadereply

import android.content.Context
import android.util.Log
import expo.modules.notifications.notifications.NotificationSerializer
import expo.modules.notifications.notifications.model.Notification
import expo.modules.notifications.notifications.model.NotificationContent
import expo.modules.notifications.notifications.model.NotificationRequest
import expo.modules.notifications.notifications.model.NotificationResponse
import expo.modules.notifications.notifications.model.TextInputNotificationResponse
import expo.modules.notifications.notifications.triggers.ChannelAwareTrigger
import expo.modules.notifications.service.NotificationsService
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONArray
import org.json.JSONObject
import java.security.SecureRandom
import java.util.Date
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

object ColdShadeReply {
  private const val CATEGORY = "beeline-reply"
  private const val CHANNEL = "beeline-notification-outcomes"
  private const val TAG = "BeelineShadeReply"
  private val random = SecureRandom()
  private val client by lazy {
    OkHttpClient.Builder()
      .retryOnConnectionFailure(false)
      .followRedirects(false)
      .followSslRedirects(false)
      .build()
  }

  /** Called on Expo's asynchronous broadcast worker, before it starts TaskManager. */
  fun handle(context: Context, response: NotificationResponse): Boolean {
    if (response !is TextInputNotificationResponse || response.actionIdentifier != "reply") return false
    val reply = runCatching { read(response) }.getOrNull() ?: return false
    val lease = ShadeReplyAdmission.begin() ?: return false
    try {
      val access = runCatching { ShadeReplyAccess.read(context) }.getOrNull() ?: return false
      val claimed = try {
        NotificationActionLedger.claim(context, reply.key)
      } catch (error: Exception) {
        Log.w(TAG, "Reply claim failed: ${error.javaClass.simpleName}")
        present(context, reply, false)
        return true
      }
      if (!claimed) return true
      val accepted = runCatching { send(access, reply) }.getOrDefault(false)
      present(context, reply, accepted)
      return true
    } finally {
      ShadeReplyAdmission.finish(lease)
    }
  }

  private data class Reply(
    val id: String,
    val key: String,
    val roomId: String,
    val parentId: String,
    val body: String,
    val text: String,
    val data: JSONObject,
    val attempt: Long,
  )

  private fun read(response: TextInputNotificationResponse): Reply? {
    val notification = response.notification.notificationRequest
    val content = notification.content
    val data = JSONObject()
    content.body?.let { body ->
      body.keys().forEach { key -> (body.opt(key) as? String)?.let { data.put(key, it) } }
    }
    val extras = NotificationSerializer.toBundle(notification).getBundle("content")?.getBundle("data")
    extras?.keySet()?.forEach { key -> extras.getString(key)?.let { data.put(key, it) } }
    if (data.optString("categoryId") != CATEGORY || notification.identifier.isEmpty()) return null
    val text = response.userText?.trim(::jsWhitespace)?.takeIf { it.isNotEmpty() } ?: return null
    val room = data.optString("cornerId", data.optString("channelId")).takeIf { it.isNotEmpty() } ?: return null
    val parent = data.optString("messageId").takeIf { it.isNotEmpty() } ?: return null
    val delivery = data.optString("deliveryId").ifEmpty { parent }
    val attemptText = data.optString("attempt", "0")
    val attempt = attemptText.toLongOrNull()?.takeIf { it.toString() == attemptText && it in 0..9_007_199_254_740_990L }
      ?: return null
    val body = content.text?.takeIf { it.isNotEmpty() } ?: data.optString("message")
    return Reply(notification.identifier, "$delivery:reply:$attemptText", room, parent, body,
      formatShadeReply(text, data.optString("agentHandle")), data, attempt)
  }

  private fun present(context: Context, reply: Reply, accepted: Boolean) {
    val data = reply.data.put("actionOutcome", "true")
    val builder = NotificationContent.Builder()
      .setTitle("Beeline")
      .setAutoDismiss(true)
      .setSound(null)
      .setVibrationPattern(longArrayOf())
    if (accepted) {
      data.remove("categoryId")
      builder.setSubtitle("Replied").setText("${reply.body}\nYou: ${reply.text}")
    } else {
      data.put("replyDraft", reply.text).put("attempt", (reply.attempt + 1).toString())
      builder.setSubtitle("Couldn't send · tap to open").setText(reply.body).setCategoryId(CATEGORY)
    }
    val request = NotificationRequest(reply.id, builder.setBody(data).build(), ChannelAwareTrigger(CHANNEL))
    NotificationsService.present(context, Notification(request, Date()))
  }

  private fun send(access: ShadeReplyAccess, reply: Reply): Boolean {
    val id = UUID.randomUUID().toString()
    val messageId = ByteArray(32).also(random::nextBytes).joinToString("") { "%02x".format(it.toInt() and 0xff) }
    val args = JSONObject().put("roomId", reply.roomId).put("parentMessageId", reply.parentId)
      .put("messageId", messageId).put("text", reply.text).put("mentions", JSONArray()).put("attachments", JSONArray())
    val frame = JSONObject().put("t", "req").put("id", id).put("op", "sendRoomReply").put("args", args).toString()
    val request = Request.Builder().url(access.liveUrl)
      .header("Sec-WebSocket-Protocol", "bearer.${access.token}").build()
    val finished = CountDownLatch(1)
    var accepted = false
    val socket = client.newWebSocket(request, object : WebSocketListener() {
      override fun onOpen(webSocket: WebSocket, response: Response) {
        if (!webSocket.send(frame)) finished.countDown()
      }

      override fun onMessage(webSocket: WebSocket, text: String) {
        val response = runCatching { JSONObject(text) }.getOrNull() ?: return
        if (response.optString("id") != id || response.optString("t") != "res") return
        accepted = response.opt("ok") == true
        finished.countDown()
      }

      override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
        finished.countDown()
      }

      override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
        finished.countDown()
      }
    })
    try {
      return finished.await(6, TimeUnit.SECONDS) && accepted
    } finally {
      socket.cancel()
    }
  }
}
