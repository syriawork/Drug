import re
with open('E:\\programs and applications\\desktop\\drug-manager\\tests\\stage7\\ipc-boundary.test.ts', 'r') as f:
    content = f.read()

# Replace the first occurrence of the expected channel list
# The pattern is: IPC_CHANNELS.orderRequestsSubmit,\n            IPC_CHANNELS.settingsGet,
# followed by .sort()
pattern = r'IPC_CHANNELS\.orderRequestsSubmit,\s*\n\s*IPC_CHANNELS\.settingsGet,'
replacement = 'IPC_CHANNELS.orderRequestsSubmit,\n            IPC_CHANNELS.orderRequestsListUnresolved,\n            IPC_CHANNELS.orderRequestsResume,\n            IPC_CHANNELS.settingsGet,'

new_content = re.sub(pattern, replacement, content, count=1)
if new_content != content:
    with open('E:\\programs and applications\\desktop\\drug-manager\\tests\\stage7\\ipc-boundary.test.ts', 'w') as f:
        f.write(new_content)
    print('Updated stage7 test source')
else:
    print('Pattern not found, trying alternative')
    # Try simpler replacement
    old = 'IPC_CHANNELS.orderRequestsSubmit,\n            IPC_CHANNELS.settingsGet,'
    new = 'IPC_CHANNELS.orderRequestsSubmit,\n            IPC_CHANNELS.orderRequestsListUnresolved,\n            IPC_CHANNELS.orderRequestsResume,\n            IPC_CHANNELS.settingsGet,'
    if old in content:
        new_content = content.replace(old, new)
        with open('E:\\programs and applications\\desktop\\drug-manager\\tests\\stage7\\ipc-boundary.test.ts', 'w') as f:
            f.write(new_content)
        print('Updated with direct replace')
    else:
        print('Direct replace also not found')
PYEOF