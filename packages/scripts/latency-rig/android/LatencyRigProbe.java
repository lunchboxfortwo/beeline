package app.usebeeline;
import android.app.Activity;
import android.graphics.Rect;
import android.os.SystemClock;
import android.util.Log;
import android.view.View;
import android.view.WindowInsets;
import android.widget.EditText;
import android.view.ViewGroup;
import android.widget.TextView;
import org.json.JSONObject;
import java.lang.ref.WeakReference;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Base64;
/** Observes existing draws without accessibility polling or JavaScript callbacks. */
public final class LatencyRigProbe {
  private static WeakReference<View> root = new WeakReference<>(null);
  private static Pending pending;
  private static boolean profiling;
  public static synchronized void setProfiling(boolean enabled) {
    profiling = enabled;
    if (enabled && pending != null) pending.profiled = true;
  }
  private static final class Pending {
    final String targetId, needle, name, entry, title;
    final byte[] revision;
    int frames, blank, wrongRoom, staleTail, missingTarget, disabledInput;
    long startNanos, startMs;
    boolean submitted, profiled;
    Pending(String targetId, String name, String entry, String title, String revision) {
      this.targetId = targetId;
      this.needle = targetId.substring(0, 16);
      this.name = name;
      this.entry = entry;
      this.title = title;
      this.revision = revision == null ? null : Base64.getDecoder().decode(revision);
    }
    boolean needsRoomFrame() {
      return "room-list".equals(entry) || "push".equals(entry) || "open-corner".equals(entry);
    }
  }
  public static synchronized void expect(String targetId, String name, String entry, String title, String revision) {
    if (targetId == null || !targetId.matches("[a-f0-9]{64}") || name == null ||
        !("room-list".equals(entry) || "push".equals(entry) || "send-text".equals(entry) || "key".equals(entry) || isTap(entry))) throw new IllegalArgumentException("Invalid fixture probe");
    Pending next = new Pending(targetId, name, entry, title, revision);
    if (next.needsRoomFrame() && (next.revision == null || next.revision.length != 32))
      throw new IllegalArgumentException("Missing target content revision");
    pending = next;
  }
  public static synchronized void begin(String entry) {
    Pending p = pending;
    if (p == null || p.startNanos != 0 || !(p.entry.equals(entry) || ("send-text".equals(entry) && isTap(p.entry)))) return;
    p.profiled = profiling;
    p.startMs = System.currentTimeMillis();
    p.startNanos = SystemClock.elapsedRealtimeNanos();
    View view = root.get();
    if (view != null) view.postInvalidateOnAnimation();
  }
  public static void attach(Activity activity) {
    View view = activity.getWindow().getDecorView();
    root = new WeakReference<>(view);
    view.getViewTreeObserver().addOnDrawListener(() -> observe(view));
  }
  private static synchronized void observe(View view) {
    Pending p = pending;
    if (p == null || p.startNanos == 0 || p.submitted || !view.isHardwareAccelerated()) return;
    p.frames++;
    if (!complete(view, p)) return;
    p.submitted = true;
    view.getViewTreeObserver().registerFrameCommitCallback(() -> {
      synchronized (LatencyRigProbe.class) {
        if (pending != p) return;
      }
      long paintMs = p.startMs + (SystemClock.elapsedRealtimeNanos() - p.startNanos) / 1000000;
      try {
        JSONObject mark = new JSONObject();
        mark.put("probe", "native-frame-commit-v3"); mark.put("case", p.name); mark.put("needle", p.needle);
        mark.put("startMs", p.startMs); mark.put("paintMs", paintMs); mark.put("profiled", p.profiled);
        mark.put("framesToResult", Math.max(p.frames, (int)Math.ceil((paintMs - p.startMs) * view.getDisplay().getRefreshRate() / 1000.0)));
        JSONObject counts = new JSONObject();
        counts.put("blank", p.blank);
        counts.put("wrongRoom", p.wrongRoom);
        counts.put("staleTail", p.staleTail);
        counts.put("missingTarget", p.missingTarget);
        counts.put("disabledInput", p.disabledInput);
        mark.put("frameCounts", counts);
        Log.w("LATENCY_NATIVE", "LATENCY_VISIBLE " + mark.toString());
      } catch (Exception error) { throw new RuntimeException(error); }
      synchronized (LatencyRigProbe.class) { if (pending == p) pending = null; }
    });
    // A callback registered during draw runs on the next commit; a static result
    // (such as an empty tab) would otherwise never schedule one.
    view.postInvalidateOnAnimation();
  }
  private static boolean isTap(String entry) {
    return "react-message".equals(entry) || "open-corner".equals(entry)
      || "switch-tabs".equals(entry) || "open-composer".equals(entry);
  }
  private static boolean complete(View view, Pending p) {
    if ("switch-tabs".equals(p.entry))
      return visibleText(view, "No pinned conversations yet.", false);
    View room = roomScreen(view);
    if (p.needsRoomFrame()) {
      boolean header = room != null && (taggedText(room, "chat-title", p.title) || taggedText(room, "thread-title", p.title) || taggedText(room, "thread-bar-name", p.title));
      int top = room == null ? Integer.MAX_VALUE : composerTop(room);
      boolean archived = room != null && (taggedText(room, "room-read-only", "Chat archived (read-only)")
          || taggedText(room, "room-read-only", "Thread archived (read-only)"));
      TextView target = room == null ? null : visibleRow(room, p.targetId, top, true);
      boolean current = target != null && matchesRevision(target.getText(), p.revision);
      boolean rows = room != null && taggedText(room, "chat-message-text-", null);
      if (!header) p.wrongRoom++;
      if (!rows) p.blank++;
      if (target == null) p.missingTarget++;
      if (target != null && !current) p.staleTail++;
      if (top == Integer.MAX_VALUE && !archived) p.disabledInput++;
      return header && current && (top != Integer.MAX_VALUE || archived);
    }
    if (room == null) return false;
    if ("open-composer".equals(p.entry)) return focusedComposer(room);
    int top = composerTop(room);
    if (top == Integer.MAX_VALUE) return false;
    if ("react-message".equals(p.entry))
      return visibleRow(room, p.needle, top) && visibleReaction(room, p.needle);
    // Corner completion requires its unique fixture message inside the destination
    // Screen, not the corner title or the parent Room's list preview.
    return "key".equals(p.entry) ? visibleComposer(room, p.needle) : visibleRow(room, p.needle, top);
  }
  private static boolean taggedText(View view, String prefix, String expected) {
    if (!view.isShown() || view.getAlpha() < 0.9f) return false;
    Object tag = view.getTag(com.facebook.react.R.id.react_test_id);
    if (tag instanceof String && (expected == null ? ((String)tag).startsWith(prefix) : tag.equals(prefix))) {
      String text = view instanceof TextView ? ((TextView)view).getText().toString() : String.valueOf(view.getContentDescription());
      Rect bounds = new Rect();
      if (!text.isEmpty() && (expected == null || text.equals(expected) || text.equals("#" + expected))
          && view.getGlobalVisibleRect(bounds) && bounds.height() >= (view instanceof TextView ? ((TextView)view).getLineHeight() : 1)) return true;
    }
    if (view instanceof ViewGroup) {
      ViewGroup group = (ViewGroup)view;
      for (int i=0; i<group.getChildCount(); i++)
        if (taggedText(group.getChildAt(i), prefix, expected)) return true;
    }
    return false;
  }
  private static boolean visibleReaction(View view, String needle) {
    Object tag = view.getTag(com.facebook.react.R.id.react_test_id);
    if (tag instanceof String && ((String)tag).startsWith("reaction-chip-" + needle))
      return visibleText(view, "👍, 2 reactions", true);
    if (view instanceof ViewGroup) {
      ViewGroup group = (ViewGroup)view;
      for (int i=0; i<group.getChildCount(); i++)
        if (visibleReaction(group.getChildAt(i), needle)) return true;
    }
    return false;
  }
  private static boolean visibleText(View view, String text, boolean description) {
    if (!view.isShown() || view.getAlpha() < 0.9f) return false;
    CharSequence value = description ? view.getContentDescription()
      : view instanceof TextView ? ((TextView)view).getText() : null;
    Rect bounds = new Rect();
    if (value != null && (description ? text.contentEquals(value) : value.toString().contains(text))
        && view.getGlobalVisibleRect(bounds) && bounds.height() >= (view instanceof TextView ? ((TextView)view).getLineHeight() : view.getHeight())) return true;
    if (view instanceof ViewGroup) {
      ViewGroup group = (ViewGroup)view;
      for (int i=0; i<group.getChildCount(); i++)
        if (visibleText(group.getChildAt(i), text, description)) return true;
    }
    return false;
  }
  private static boolean focusedComposer(View view) {
    if (!view.isShown() || view.getAlpha() < 0.9f) return false;
    if (view instanceof EditText && view.hasFocus()
        && "Message".contentEquals(view.getContentDescription() == null ? "" : view.getContentDescription())) {
      WindowInsets insets = view.getRootWindowInsets();
      Rect bounds = new Rect();
      return insets != null && insets.isVisible(WindowInsets.Type.ime())
        && view.getGlobalVisibleRect(bounds) && bounds.height() >= ((EditText)view).getLineHeight();
    }
    if (view instanceof ViewGroup) {
      ViewGroup group = (ViewGroup)view;
      for (int i=0; i<group.getChildCount(); i++) if (focusedComposer(group.getChildAt(i))) return true;
    }
    return false;
  }
  private static View roomScreen(View view) {
    Object tag = view.getTag(com.facebook.react.R.id.react_test_id);
    if (!view.isShown() || view.getAlpha() < 0.9f) return null;
    if (tag instanceof String && ((String)tag).startsWith("room-frame-") && view.getGlobalVisibleRect(new Rect())) return view;
    if (view instanceof ViewGroup) {
      ViewGroup group = (ViewGroup)view;
      for (int i=0; i<group.getChildCount(); i++) {
        View room = roomScreen(group.getChildAt(i));
        if (room != null) return room;
      }
    }
    return null;
  }
  private static boolean visibleComposer(View view, String needle) {
    if (!view.isShown() || view.getAlpha() < 0.9f) return false;
    if (view instanceof TextView && "Message".contentEquals(view.getContentDescription() == null ? "" : view.getContentDescription())
        && ((TextView)view).getText().toString().contains(needle)) {
      Rect bounds = new Rect();
      return view.getGlobalVisibleRect(bounds) && bounds.height() >= ((TextView)view).getLineHeight();
    }
    if (view instanceof ViewGroup) {
      ViewGroup group = (ViewGroup)view;
      for (int i = 0; i < group.getChildCount(); i++) if (visibleComposer(group.getChildAt(i), needle)) return true;
    }
    return false;
  }
  private static int composerTop(View view) {
    if (view instanceof EditText && view.isEnabled() && ((EditText)view).getKeyListener() != null && view.isShown() && view.getAlpha() >= 0.9f && "Message".contentEquals(view.getContentDescription() == null ? "" : view.getContentDescription())) {
      Rect bounds = new Rect();
      if (view.getGlobalVisibleRect(bounds)) return bounds.top;
    }
    int top = Integer.MAX_VALUE;
    if (view instanceof ViewGroup) {
      ViewGroup group = (ViewGroup)view;
      for (int i=0; i<group.getChildCount(); i++) top = Math.min(top, composerTop(group.getChildAt(i)));
    }
    return top;
  }
  private static boolean visibleRow(View view, String needle, int composerTop) {
    return visibleRow(view, needle, composerTop, false) != null;
  }
  private static boolean matchesRevision(CharSequence content, byte[] expected) {
    try {
      byte[] text = content.toString().stripTrailing().getBytes(StandardCharsets.UTF_8);
      return MessageDigest.isEqual(expected, MessageDigest.getInstance("SHA-256").digest(text));
    } catch (NoSuchAlgorithmException impossible) {
      throw new AssertionError(impossible);
    }
  }
  private static TextView visibleRow(View view, String needle, int composerTop, boolean requireId) {
    if (!view.isShown() || view.getAlpha() < 0.9f) return null;
    Object tag = view.getTag(com.facebook.react.R.id.react_test_id);
    if (view instanceof TextView &&
        (requireId ? ("chat-message-text-" + needle).equals(tag)
          : ((TextView)view).getText().toString().contains(needle))) {
      Rect bounds = new Rect();
      if (view.getGlobalVisibleRect(bounds) && Math.min(bounds.bottom, composerTop)-bounds.top >= ((TextView)view).getLineHeight()) return (TextView)view;
    }
    if (view instanceof ViewGroup) {
      ViewGroup group = (ViewGroup)view;
      for (int i=0; i<group.getChildCount(); i++) {
        TextView row = visibleRow(group.getChildAt(i), needle, composerTop, requireId);
        if (row != null) return row;
      }
    }
    return null;
  }
}
