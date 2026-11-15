// Write a file so that a reader (or the next launch) sees either the old content or the new, never part of one:
// the bytes go to a temporary file next to the target, which then takes the target's place in one rename.
import fs from 'node:fs'

let counter = 0

export async function writeFileAtomic(file: string, data: Uint8Array | string): Promise<void> {
  const tmp = `${file}.${process.pid}.${++counter}.tmp`
  try {
    await fs.promises.writeFile(tmp, data)
    await fs.promises.rename(tmp, file)
  } catch (err) {
    await fs.promises.rm(tmp, { force: true }).catch(() => undefined)
    throw err
  }
}
