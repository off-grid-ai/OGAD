import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

/**
 * A menu entry, a desktop icon or an autostart entry made for the AppImage names its file. Updates used to
 * save the new version under a new name (`off-grid-ai-0.0.63.AppImage`), so after one update every entry
 * pointed at a file that was gone and the app seemed to have disappeared. New downloads keep one name;
 * this points the entries that are already broken at the file that is running.
 */
/** The program an Exec or TryExec line runs: quoted whole, or up to the first space. */
// The spec allows spaces around the =.
const LAUNCH = /^(?:Exec|TryExec)[ \t]*=[ \t]*(?:"([^"]*)"|(\S+))/gm
/** One of our AppImages, named by its whole path. */
const OURS = /^\/(?:[^\s"']*\/)?off-grid-ai[^\s"'/]*\.AppImage$/i

/** Our AppImage paths the entry launches. A path with a space in it is left alone. */
function launched(text: string): string[] {
  return [...text.matchAll(LAUNCH)].map((m) => m[1] ?? m[2] ?? '').filter((file) => OURS.test(file))
}

function launcherFolders(env: NodeJS.ProcessEnv, home: string): string[] {
  return [
    path.join(env['XDG_DATA_HOME'] || path.join(home, '.local/share'), 'applications'),
    path.join(env['XDG_CONFIG_HOME'] || path.join(home, '.config'), 'autostart'),
    path.join(home, 'Desktop')
  ]
}

async function exists(file: string): Promise<boolean> {
  return fs.access(file).then(
    () => true,
    () => false
  )
}

/** Returns the entries it repaired. An entry whose AppImage still exists is left as it is. */
export async function repairAppImageLaunchers(
  env: NodeJS.ProcessEnv = process.env,
  home = os.homedir()
): Promise<string[]> {
  const appImage = env['APPIMAGE']
  // A path with a space would need the entry's own quoting, so those are left alone.
  if (!appImage || /\s/.test(appImage)) return []
  const repaired: string[] = []
  for (const folder of launcherFolders(env, home)) {
    const names = await fs.readdir(folder).catch(() => [] as string[])
    for (const name of names.filter((entry) => entry.endsWith('.desktop'))) {
      const file = path.join(folder, name)
      const text = await fs.readFile(file, 'utf8').catch(() => '')
      const gone: string[] = []
      for (const old of launched(text)) {
        if (old !== appImage && !gone.includes(old) && !(await exists(old))) gone.push(old)
      }
      if (gone.length === 0) continue
      const next = text.replace(LAUNCH, (line, quoted?: string, bare?: string) => {
        const file = quoted ?? bare ?? ''
        return gone.includes(file) ? line.replace(file, () => appImage) : line
      })
      await fs.writeFile(file, next).then(
        () => repaired.push(file),
        (error) => console.warn(`[launcher] could not repair ${file}:`, error)
      )
    }
  }
  return repaired
}
