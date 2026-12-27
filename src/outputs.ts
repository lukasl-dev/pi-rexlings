import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  realpath,
  rename,
  rm,
} from "node:fs/promises";
import { basename, join, resolve, sep } from "node:path";
import { uuid } from "./artifacts.ts";

export async function snapshot(
  directory: string,
  batch: string,
  paths: string[],
): Promise<string[]> {
  if (!uuid.test(batch)) throw new Error("Invalid artefact batch");

  const root = join(directory, "outputs");
  await mkdir(root, { mode: 0o700, recursive: true });
  const staging = await mkdtemp(join(root, ".pending-"));
  const target = await realpath(staging);
  const names = new Set<string>();

  try {
    for (const path of paths) {
      const source = resolve(path);
      const name = basename(source);
      if (!name || names.has(name))
        throw new Error("Expected unique file names");
      names.add(name);

      const canonical = await realpath(source);
      if (target.startsWith(canonical + sep))
        throw new Error("Cannot publish an ancestor of the output directory");

      await cp(source, join(staging, name), {
        recursive: true,
        force: false,
        errorOnExist: true,
        async filter(entry) {
          const info = await lstat(entry);
          if (!info.isFile() && !info.isDirectory())
            throw new Error("Not a regular file or directory: " + entry);
          return true;
        },
      });
    }

    await rename(staging, join(root, batch));
    return [...names];
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
}
