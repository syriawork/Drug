with open('E:\\programs and applications\\desktop\\drug-manager\\tests\\stage9\\users-ipc.test.ts', 'r') as f:
    content = f.read()

old = "assert.deepEqual(Object.keys(api['orderRequests']).sort(), ['get', 'list', 'submit'])"
new = "assert.deepEqual(Object.keys(api['orderRequests']).sort(), ['get', 'list', 'listUnresolved', 'resume', 'submit'])"

if old in content:
    content = content.replace(old, new)
    with open('E:\\programs and applications\\desktop\\drug-manager\\tests\\stage9\\users-ipc.test.ts', 'w') as f:
        f.write(content)
    print('Source test file updated')
else:
    print('Pattern not found in source')