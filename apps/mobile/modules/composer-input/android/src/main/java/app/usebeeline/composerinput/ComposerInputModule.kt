package app.usebeeline.composerinput

import android.view.inputmethod.BaseInputConnection
import com.facebook.react.bridge.UiThreadUtil
import com.facebook.react.views.textinput.ReactEditText
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.util.concurrent.FutureTask

class ComposerInputModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("ComposerInput")

    Function("replaceText") { tag: Int, replacement: String ->
      // JS uses the returned count before it handles another change event.
      val operation = FutureTask<Int?> {
        val field = appContext.currentActivity?.findViewById<ReactEditText>(tag)
        val editable = field?.text
        if (field == null || editable == null) return@FutureTask null

        BaseInputConnection.removeComposingSpans(editable)
        editable.replace(0, editable.length, replacement)
        field.setSelection(editable.length)
        appliedEventCount(field)
      }
      if (UiThreadUtil.isOnUiThread()) operation.run() else UiThreadUtil.runOnUiThread(operation)
      operation.get()
    }
  }

  // RN exposes a monotonic check for count >= nativeEventCount. Find the
  // first accepted count without advancing it past RN's own change event.
  private fun appliedEventCount(field: ReactEditText): Int {
    var low = 0
    var high = Int.MAX_VALUE
    while (low < high) {
      val middle = low + (high - low) / 2
      if (field.canUpdateWithEventCount(middle)) high = middle else low = middle + 1
    }
    return low
  }
}
