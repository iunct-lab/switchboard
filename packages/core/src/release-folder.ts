/** Where a Task may not be started on an instance installed from a Release: its own folder is replaced by the next update. */
import { existsSync, realpathSync } from "node:fs";
import { join, resolve, sep } from "node:path";

export const RELEASE_FOLDER_CLOSED = "この構成では Switchboard 自身のフォルダに Task を始められません（Release から入れた版は書き換えても次の更新で替わります）";

export const inReleaseFolder = (home: string, dir: string | undefined): boolean => {
  if (dir === undefined) return false;
  const real = (p: string) => (existsSync(p) ? realpathSync(p) : resolve(p));
  const d = real(dir), root = real(join(home, "releases"));
  return d === root || d.startsWith(root + sep);
};
