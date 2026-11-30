# Adds the temporary probe refs, the opacity band and the build's own link
# scheme to a checkout (main or branch sources). Never committed to sources.
import sys, shutil
root = sys.argv[1] + '/apps/mobile/sources'
shutil.copy(__import__('os').path.join(__import__('os').path.dirname(__file__), 'hdr-probe.ts'), root + '/ui/shell/hdr-probe.ts')
def patch(path, old, new, imp):
    p = root + path; s = open(p).read()
    if 'hdr-probe' in s: return
    assert old in s, (path, old); s = s.replace(old, new, 1)
    s = imp + '\n' + s
    open(p, 'w').write(s)
patch('/ui/shell/TabHeader.tsx', 'testID="shared-tab-header"', 'ref={(el: any) => { probe.header = el; }} testID="shared-tab-header"', "import { probe } from './hdr-probe';")
# Opacity check: a magenta band under the header overlay (above the pages).
# Any magenta pixel inside the header in a screenshot means the header lets
# what is behind it show through.
p = root + '/ui/shell/TabHeader.tsx'; s = open(p).read()
if '#ff00ff' not in s:
    old = '{host ? <YStack position="absolute" top={0}'
    assert old in s
    s = s.replace(old, '{host && visible ? <YStack position="absolute" top={0} left={0} right={0} height={60} backgroundColor="#ff00ff" pointerEvents="none" /> : null}\n        ' + old, 1)
    open(p, 'w').write(s)
ph = open(root + '/ui/shell/PhoneTabScreen.tsx').read()
if 'testID="tab-header-space"' in ph:
    patch('/ui/shell/PhoneTabScreen.tsx', 'testID="tab-header-space"', 'ref={(el: any) => { probe.space = el; probe.standIn = Boolean(standIn); }} testID="tab-header-space"', "import { probe } from './hdr-probe';")
else:
    patch('/ui/shell/PhoneTabScreen.tsx', '<YStack height={sharedHeader} flexShrink={0} />', '<YStack ref={(el: any) => { probe.space = el; }} height={sharedHeader} flexShrink={0} />', "import { probe } from './hdr-probe';")
patch('/ui/screens/chats/ChatTree.tsx', 'testID={`chat-${item.room.id}`}', 'ref={first ? (el: any) => { probe.row = el; } : undefined}\n        testID={`chat-${item.room.id}`}', "import { probe } from '@/ui/shell/hdr-probe';")
# The route on screen, so each step can check it reached the right place.
patch('/ui/shell/WorkspaceTabShell.tsx', 'const pathname=usePathname();', 'const pathname=usePathname();probe.path=pathname;', "import { probe } from './hdr-probe';")
# The build's own URL scheme (app.config.js) must be accepted as a review link.
p = root + '/buzz/review-link.ts'; s = open(p).read()
if "'hdrsettle'" not in s:
    s = s.replace("const MOBILE_APP_SCHEMES = ['beeline'] as const;", "const MOBILE_APP_SCHEMES = ['beeline', 'hdrsettle'] as const;")
    assert "'hdrsettle'" in s; open(p, 'w').write(s)
print('instrumented')
