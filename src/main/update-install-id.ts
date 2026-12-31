// The update check says nothing about who is asking.
//
// electron-updater makes a random id for each install, keeps it in `.updaterId` and sends it with every check, for
// releases that go to a share of the installs first. We have none of those, so every install sends the same value.
import fs from 'node:fs'
import path from 'node:path'

const SAME_FOR_EVERYONE = '00000000-0000-0000-0000-000000000000'

/** Fills the place where the updater keeps its id, so it never makes one or writes the file. */
export function sendNoInstallId(updater: object): void {
  const { stagingUserIdPromise } = updater as { stagingUserIdPromise?: { value: Promise<string> } }
  if (!stagingUserIdPromise) throw new Error('electron-updater keeps its install id somewhere new.')
  stagingUserIdPromise.value = Promise.resolve(SAME_FOR_EVERYONE)
}

/** Removes the id an earlier version of the app left in the profile. The file holds nothing else. */
export function forgetInstallId(userData: string): void {
  try {
    fs.rmSync(path.join(userData, '.updaterId'), { force: true })
  } catch (error) {
    console.warn('[update] the old install id could not be removed', error)
  }
}
