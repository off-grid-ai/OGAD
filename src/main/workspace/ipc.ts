// Files and terminal wiring: registers the chat tools and the IPC the chat and Settings use.
// Thin Electron glue over tested modules.

import { BrowserWindow, dialog, ipcMain } from 'electron'
import type { WorkspaceSettings } from '@offgrid/workspace'
import { registerToolExtension } from '../tools'
import { registerWorkspaceTools } from '../tools/workspaceToolExtension'
import { getActionsRuntime } from '../actions/use-runtime'
import { answerAsk, parseAnswer } from './ask'
import { pruneChanges, undoChange } from './changes'
import { stopRun } from './runner'
import { sandboxStatus } from './sandbox'
import {
  getWorkspaceSettings,
  grantFolder,
  onWorkspaceSettings,
  editWorkspaceList,
  patchWorkspaceSettings,
  revokeFolder,
  setAllowAllChat
} from './settings'

function broadcast(settings: WorkspaceSettings): void {
  for (const win of BrowserWindow.getAllWindows()) {
    try {
      win.webContents.send('workspace:settings-changed', settings)
    } catch {
      /* window gone */
    }
  }
}

export function registerWorkspaceIpc(): void {
  registerWorkspaceTools(registerToolExtension, getActionsRuntime)
  onWorkspaceSettings(broadcast)
  void pruneChanges()

  ipcMain.handle('workspace:get-settings', () => getWorkspaceSettings())
  ipcMain.handle('workspace:set-settings', (_event, patch: unknown) =>
    patchWorkspaceSettings(patch)
  )
  ipcMain.handle('workspace:edit-list', (_event, key: unknown, op: unknown, value: unknown) =>
    (key === 'blocked' || key === 'commandRules' || key === 'fileRules') &&
    (op === 'add' || op === 'remove')
      ? editWorkspaceList(key, op, value)
      : getWorkspaceSettings()
  )
  ipcMain.handle('workspace:set-allow-all', (_event, conversationId: unknown, on: unknown) =>
    typeof conversationId === 'string' && conversationId
      ? setAllowAllChat(conversationId, on === true)
      : getWorkspaceSettings()
  )
  ipcMain.handle('workspace:sandbox-status', () => sandboxStatus())

  /** Pick a folder with the system dialog and grant it (to one chat, or every chat). */
  ipcMain.handle('workspace:add-folder', async (event, conversationId: unknown) => {
    const win = BrowserWindow.fromWebContents(event.sender) ?? undefined
    const picked = win
      ? await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'] })
      : await dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'] })
    if (picked.canceled || !picked.filePaths[0]) return null
    return grantFolder(
      picked.filePaths[0],
      typeof conversationId === 'string' && conversationId ? conversationId : undefined
    )
  })
  ipcMain.handle('workspace:grant-folder', (_event, folder: unknown, conversationId: unknown) =>
    typeof folder === 'string' && folder
      ? grantFolder(
          folder,
          typeof conversationId === 'string' && conversationId ? conversationId : undefined
        )
      : getWorkspaceSettings()
  )
  ipcMain.handle('workspace:revoke-folder', (_event, folder: unknown, conversationId: unknown) =>
    typeof folder === 'string'
      ? revokeFolder(
          folder,
          typeof conversationId === 'string' && conversationId ? conversationId : undefined
        )
      : getWorkspaceSettings()
  )

  ipcMain.handle('workspace:answer', (_event, id: unknown, answer: unknown) => {
    const parsed = parseAnswer(answer)
    return typeof id === 'string' && parsed ? answerAsk(id, parsed) : false
  })
  ipcMain.handle('workspace:stop-run', (_event, runId: unknown) =>
    typeof runId === 'string' ? stopRun(runId) : false
  )
  ipcMain.handle('workspace:undo', (_event, changeId: unknown) =>
    typeof changeId === 'string' ? undoChange(changeId) : { ok: false, detail: 'not a change id' }
  )
}
