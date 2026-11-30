---
name: android-emulator
description: Lease an existing host emulator for Android or Expo work.
---

Request an ordinary MCP grant with `request_grant(mode:"request", kind:"mcp", target:"android-emulator", action:"Use a running emulator", capabilities:"Use across rooms in this workspace", reason, purpose)`. An Always approval follows the same agent and requester across rooms in this workspace. After approval, call the android-emulator **lease** tool. A busy response means every running lane is in use. For unavailable, ask the operator to check the broker and device availability.

Export the returned `ADB_SERVER_SOCKET` and `ANDROID_SERIAL` in the environment of every adb or Expo process. Check `adb devices` for the returned serial before using the device. The returned `adbCommandPrefix` is an argv array for tools that take explicit host and port options.

Call **release** when finished. An idle lease or a disconnected MCP client also releases the lane. Obtain a new lease and environment before resuming. Use only existing devices.
