/* eslint-disable @typescript-eslint/no-require-imports */
// Playwright starts Electron with `--password-store=basic`, so safeStorage reports no encryption on
// Linux. Tests of what a person's own keyring keeps put the real one back before the app starts.
const path = require('node:path')
const { app } = require('electron')
if (process.platform === 'linux') {
  app.commandLine.appendSwitch('password-store', 'gnome-libsecret')
}
// The app finds its preload, name and version beside its own path, which is otherwise this folder.
const root = path.resolve(__dirname, '../..')
const { name, version } = require('../../package.json')
app.setAppPath(root)
app.setName(name)
app.setVersion(version)
require('../../out/main/index.js')
