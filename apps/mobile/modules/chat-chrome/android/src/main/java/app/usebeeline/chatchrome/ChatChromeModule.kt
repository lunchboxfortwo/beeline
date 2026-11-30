package app.usebeeline.chatchrome

import android.content.Context
import android.view.View
import android.view.ViewTreeObserver
import android.widget.ScrollView
import com.facebook.react.R
import com.facebook.react.uimanager.util.ReactFindViewUtil
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView
import kotlin.math.abs

class ChatChromeModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("ChatChrome")
    View(ChatChromeView::class) {
      Events("onChromeInsetChange")
      Prop("pinThreshold") { view: ChatChromeView, threshold: Double ->
        view.pinThreshold = threshold * view.resources.displayMetrics.density
      }
    }
  }
}

/** This view scopes its scroll and footer to the same mounted chat. */
class ChatChromeView(context: Context, appContext: AppContext) :
  ExpoView(context, appContext), ViewTreeObserver.OnPreDrawListener {
  private val onChromeInsetChange by EventDispatcher()
  var pinThreshold = 0.0
  private var scroll: ScrollView? = null
  private var footer: View? = null
  private var lastInset = -1
  private val scrollLocation = IntArray(2)
  private val footerLocation = IntArray(2)

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    viewTreeObserver.addOnPreDrawListener(this)
  }

  override fun onDetachedFromWindow() {
    viewTreeObserver.removeOnPreDrawListener(this)
    scroll = null
    footer = null
    lastInset = -1
    super.onDetachedFromWindow()
  }

  private fun findFooter(): View? {
    var host: View? = this
    while (host != null && host.getTag(R.id.view_tag_native_id) != "chat-keyboard-body") {
      host = host.parent as? View
    }
    return host?.let { ReactFindViewUtil.findView(it, "chat-keyboard-footer") }
  }

  override fun onPreDraw(): Boolean {
    val list = scroll?.takeIf { it.isAttachedToWindow } ?: (
      ReactFindViewUtil.findView(this, "chat-keyboard-scroll") as? ScrollView
    )?.also { scroll = it; lastInset = -1 } ?: return true
    val chrome = footer?.takeIf { it.isAttachedToWindow } ?: findFooter()?.also { footer = it } ?: return true
    val content = list.getChildAt(0) ?: return true
    if (list.height == 0 || chrome.height == 0) return true
    list.getLocationInWindow(scrollLocation)
    chrome.getLocationInWindow(footerLocation)
    val inset = (scrollLocation[1] + list.height - footerLocation[1]).coerceIn(0, list.height)
    val oldInset = if (lastInset < 0) list.paddingBottom else lastInset
    val oldTail = (content.bottom - list.height + oldInset).coerceAtLeast(0)
    val pinned = abs(list.scrollY - oldTail) <= pinThreshold
    if (list.paddingBottom != inset) {
      list.setPadding(list.paddingLeft, list.paddingTop, list.paddingRight, inset)
    }
    if (inset != lastInset) {
      val tail = (content.bottom - list.height + inset).coerceAtLeast(0)
      val target = if (pinned) tail else list.scrollY.coerceAtMost(tail)
      if (target != list.scrollY) list.scrollTo(list.scrollX, target)
      list.invalidate()
      lastInset = inset
      onChromeInsetChange(mapOf("bottom" to inset / resources.displayMetrics.density))
    }
    return true
  }
}
