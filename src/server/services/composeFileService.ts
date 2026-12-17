import { createHash, randomUUID } from "node:crypto";
import { type BigIntStats, constants } from "node:fs";
import * as fs from "node:fs/promises";
import path from "node:path";

import { ServiceSource } from "@shared";
import type { ApplyComposeUpdate } from "@shared/requestSchemas.js";
import type { ComposePin } from "@shared/responseSchemas.js";

import { serviceRepository } from "../db/serviceRepository.js";
import { requirePlainFilePolicy } from "../lib/composeFilePolicy.js";
import { indexTags, tagPattern } from "../lib/composeTag.js";
import { config, DEFAULT_DOCKER_SOCKET } from "../lib/config.js";
import { dockerRuntime } from "./containerRuntime/dockerRuntime.js";

const MAX_BYTES = 1024 * 1024;
const MAX_CACHED_FILES = 16;
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const identity = (s: BigIntStats) => `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;

export class ComposeConflict extends Error {}

function currentUpdate(id: string) {
  const service = serviceRepository.getService(id);
  const meta = service?.metadata;
  const target = meta?.latestVersion;

  if (
    !service ||
    service.source !== ServiceSource.DOCKER ||
    !meta?.hasUpdate ||
    meta.latestDigest ||
    !meta.updateCheckedAt ||
    !meta.image ||
    !meta.imageTag ||
    !target ||
    !tagPattern.test(target) ||
    !meta.containerId ||
    dockerRuntime.resolveHost(meta.dockerHostId ?? "") !== DEFAULT_DOCKER_SOCKET
  )
    return null;

  return {
    service,
    target,
    running: `${meta.image}:${meta.imageTag}`,
    digest: meta.imageDigest,
    containerId: meta.containerId,
    image: meta.image,
  };
}

async function statFile(file: string) {
  if ((await fs.realpath(file)) !== file) return null;

  const stat = await fs.lstat(file, { bigint: true });

  return stat.isFile() && stat.nlink === 1n && stat.size <= MAX_BYTES ? stat : null;
}

// Read a bounded regular file through one descriptor; never follow a replacement symlink.
async function readText(file: string, stat: BigIntStats) {
  const fd = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);

  try {
    if (identity(await fd.stat({ bigint: true })) !== identity(stat)) throw new ComposeConflict();

    const buf = Buffer.alloc(Number(stat.size));
    let offset = 0;

    while (offset < buf.length) {
      const { bytesRead } = await fd.read(buf, offset, buf.length - offset, offset);

      if (!bytesRead) throw new ComposeConflict();

      offset += bytesRead;
    }

    if (identity(await fd.stat({ bigint: true })) !== identity(stat)) throw new ComposeConflict();

    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buf);
  } finally {
    await fd.close();
  }
}

class ComposeFileService {
  // Store pin offsets, not entire documents. Share in-flight reads across rows in the same stack.
  private indexes = new Map<
    string,
    { stamp: string; pins: Promise<ReturnType<typeof indexTags>> }
  >();
  private writes = new Map<string, Promise<unknown>>();

  private async index(file: string, stat: BigIntStats) {
    const stamp = identity(stat);
    const cached = this.indexes.get(file);

    if (cached?.stamp === stamp) return cached.pins;

    if (this.indexes.size >= MAX_CACHED_FILES)
      this.indexes.delete(this.indexes.keys().next().value!);

    const pins = readText(file, stat).then(indexTags);

    this.indexes.set(file, { stamp, pins });
    try {
      return await pins;
    } catch (err) {
      if (this.indexes.get(file)?.pins === pins) this.indexes.delete(file);

      throw err;
    }
  }

  private async serialize<T>(file: string, run: () => Promise<T>) {
    const next = (this.writes.get(file) ?? Promise.resolve()).catch(() => {}).then(run);

    this.writes.set(file, next);
    try {
      return await next;
    } finally {
      if (this.writes.get(file) === next) this.writes.delete(file);
    }
  }

  async resolve(id: string, update?: ApplyComposeUpdate): Promise<ComposePin | null> {
    const root = config.composeRoot;
    const checked = currentUpdate(id);

    if (!root || !path.isAbsolute(root) || path.resolve(root) === path.parse(root).root || !checked)
      return null;

    const { Config } = await dockerRuntime.getContainer(checked.service).inspect();
    const key = Config.Labels?.["com.docker.compose.service"];
    const file = Config.Labels?.["com.docker.compose.project.config_files"];

    if (
      Config.Image !== checked.running ||
      !key ||
      !file ||
      file !== path.resolve(file) ||
      file.includes(",") ||
      !/\.ya?ml$/i.test(file)
    )
      return null;

    const relative = path.relative(root, file);

    if (
      !relative ||
      relative === ".." ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
    )
      return null;

    const { target, running } = checked;
    const result = (image: string): ComposePin => ({
      file: relative,
      target,
      applied: image === `${checked.image}:${target}`,
      revision: hash(JSON.stringify([file, key, image])),
    });
    const eligible = (image: string) => image === running || image === `${checked.image}:${target}`;

    if (!update) {
      const stat = await statFile(file);
      const pin = stat && (await this.index(file, stat)).get(key);

      return pin && eligible(pin.image) ? result(pin.image) : null;
    }

    return this.serialize(file, async () => {
      if (!(await statFile(file))) throw new ComposeConflict();

      // Coordinate cooperating DockDash processes too. Never steal another writer's lock.
      const lock = path.join(path.dirname(file), `.dockdash-${hash(file)}.lock`);
      const handle = await fs.open(lock, "wx", 0o600).catch((err) => {
        if (err.code === "EEXIST") throw new ComposeConflict();

        throw err;
      });

      try {
        const stat = await statFile(file);

        if (!stat) throw new ComposeConflict();

        const text = await readText(file, stat);
        const pin = indexTags(text).get(key);

        if (
          !pin ||
          pin.image !== running ||
          update.expectedVersion !== target ||
          update.revision !== result(pin.image).revision
        )
          throw new ComposeConflict();

        const next = text.slice(0, pin.start) + target + text.slice(pin.end);

        await fs.access(file, constants.W_OK);
        const temp = path.join(path.dirname(file), `.dockdash-${randomUUID()}`);
        const fd = await fs.open(temp, "wx", 0o600);

        try {
          const tempStat = await fd.stat({ bigint: true });

          await Promise.all([
            requirePlainFilePolicy(file, stat.mode),
            requirePlainFilePolicy(temp, tempStat.mode),
          ]);
          await fd.writeFile(next);
          await fd.chown(Number(stat.uid), Number(stat.gid));
          await fd.chmod(Number(stat.mode & 0o777n));
          const fresh = await statFile(file);

          if (
            !fresh ||
            identity(fresh) !== identity(stat) ||
            (await readText(file, fresh)) !== text
          )
            throw new ComposeConflict();

          const current = currentUpdate(id);

          if (
            !current ||
            current.containerId !== checked.containerId ||
            current.running !== running ||
            current.target !== target ||
            current.digest !== checked.digest
          )
            throw new ComposeConflict();

          await fs.rename(temp, file);
          this.indexes.delete(file);
        } finally {
          await fd.close();
          await fs.rm(temp, { force: true });
        }

        return result(`${checked.image}:${target}`);
      } finally {
        await handle.close();
        await fs.unlink(lock);
      }
    });
  }
}

export const composeFileService = new ComposeFileService();
