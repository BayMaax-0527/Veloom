import {
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { createHash } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { check, hash, iso, requireItem, type Binding } from "@veloom/context-loom/core/Contracts.js";
import {
  applyHunksPatch,
  applyPatch,
  ticketId,
  type DeliveryMaterial,
  type SourceCheck,
} from "@veloom/context-loom/core/DeliveryPrimitives.js";
import type { Verification } from "@veloom/context-loom/core/Delivery.js";
import { GLOBAL_LOOM_ID } from "@veloom/shared/LoomTypes.js";
import { resolveProjectPath } from "@veloom/shared/ProjectFiles.js";
import { isBlockedSensitiveHostPath, isProtectedSensitiveFile } from "@veloom/shared/SecurityRules.js";
import { isDirectCanonicalMatch, renameSyncWithWinRetry } from "@veloom/shared/WinFsHelpers.js";
import type { Outcome, SubmitGate } from "./CoreDeliveryMail.js";
import {
  captureBinding,
  excludedLocation,
  projectBinding,
  verifyWorkspaceVersion,
  verifyWorkspaceExcerpt,
  workspaceFileStamp,
} from "./CoreSources.js";
import { maxOfficeBytes, officeStamp, officeTypes } from "./CoreOffice.js";
import { officeDigest, renderOfficePlan } from "./LiteFileOffice.js";
import type { LiteFilePlan } from "@veloom/shared/LoomLite.js";
import { readOptional, resolveUnder } from "./BackupFiles.js";
import { resolveQuickInboxDir } from "./QuickInbox.js";
import { dayEntries } from "./QuickInboxStorage.js";

export type DeliveryProject = { id: string; name: string; path: string };
export type FileContext = {
  project: DeliveryProject;
  binding: Binding;
  excludedRoot: string;
  office: boolean;
  exportOrigins?: ReadonlySet<string>;
  protectedFilePatterns?: string[];
};
export type Trash = (path: string) => Promise<void>;

const verify: (
  project: DeliveryProject,
  source: string,
  path: string,
  version: string,
  domain: Binding["domain"],
  excludedRoot: string,
  office: boolean,
  exportOrigins?: ReadonlySet<string>
) => Promise<boolean> = verifyWorkspaceVersion;
const currentProject: (
  project: DeliveryProject,
  domain: Binding["domain"],
  excludedRoot: string,
  office: boolean
) => Promise<Binding> = projectBinding;

export async function verifyFileSource(ctx: FileContext, ref: SourceCheck) {
  if (officeTypes.test(ref.locator)) {
    await signedFile(ctx, ref);
    return;
  }
  const { project, binding, excludedRoot, office } = ctx;
  check(
    await verify(
      project,
      binding.source,
      ref.locator,
      ref.version,
      binding.domain,
      excludedRoot,
      office,
      ctx.exportOrigins
    ),
    "引用文件、项目身份或版本已经变化"
  );
}

// Revisit precisely the dated entry without re-reading a month of captures.
export function verifyCapture(dataDir: string, binding: Binding, ref: SourceCheck) {
  const scope = captureBinding(binding.domain);
  const [day, entry] = ref.locator.split("#");
  check(
    binding.category === "capture" &&
      binding.source === scope.source &&
      ref.source === binding.source &&
      [scope, captureBinding(binding.domain, "local"), captureBinding(binding.domain, "vision")].some(
        (s) => s.fingerprint === binding.fingerprint
      ) &&
      binding.account === scope.account &&
      /^\d{4}-\d\d-\d\d$/.test(day) &&
      ref.locator === day + "#" + ref.object &&
      entry === ref.object,
    "收集定位不明确"
  );
  const path = resolveUnder(resolveQuickInboxDir(dataDir, GLOBAL_LOOM_ID), day + ".md");
  const info = lstatSync(path);
  check(info.size <= 4 * 1024 * 1024 && info.nlink === 1 && info.isFile(), "收集原件无法核实");
  const rows = dayEntries(
    new TextDecoder("utf-8", { fatal: true }).decode(requireItem(readOptional(path))),
    true
  ).filter((row) => row.id === entry);
  const header = rows[0]?.body.match(/^### (\d\d:\d\d)(?: · (个人|工作))?/);
  check(
    rows.length === 1 && header && (header[2] === "个人" ? "personal" : "work") === binding.domain,
    "收集范围或定位已经变化"
  );
  const when = iso(Date.parse(rows[0].at ?? day + "T" + header[1] + ":00"));
  check(
    when === ref.when && hash(rows[0].body.split("\n").slice(1).join("\n").trim(), when) === ref.version,
    "收集记录已修改或含未核实的附件"
  );
}

const identity = (s: Stats) => workspaceFileStamp(s);
const sameObject = (a: Stats, b: Stats) => a.dev === b.dev && a.ino === b.ino;
const safeTarget = (path: string) =>
  check(isDirectCanonicalMatch(path, realpathSync(path)), "目标路径已变化");
const bom = Buffer.from([0xef, 0xbb, 0xbf]);
const noFollow = constants.O_NOFOLLOW | constants.O_NONBLOCK;

// Keep the last inode, exact bytes and reviewed version together. O_NOFOLLOW is
// required for the final component. realpath and the project binding protect its parents.
function snapshot(path: string, binary = false) {
  safeTarget(path);
  const fd = openSync(path, constants.O_RDONLY | noFollow);
  try {
    const stat = fstatSync(fd);
    check(
      stat.isFile() &&
        stat.nlink === 1 &&
        stat.size <= (binary ? maxOfficeBytes : 256000) &&
        !(stat.mode & 0o7000),
      "文件无法独立核验"
    );
    const scratch = Buffer.alloc(stat.size + 1);
    const count = readSync(fd, scratch, 0, scratch.length, 0);
    safeTarget(path);
    check(
      count === stat.size &&
        identity(lstatSync(path)) === identity(stat) &&
        identity(fstatSync(fd)) === identity(stat),
      "读取期间文件已改变"
    );
    const bytes = scratch.subarray(0, count);
    let text = "";
    if (!binary) {
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch (err) {
        if (!/\.(?:csv|tsv)$/i.test(path)) throw err;
        text = new TextDecoder("gb18030", { fatal: true }).decode(bytes);
      }
      check(!text.includes("\0"), "二进制内容");
    }
    const withBom = bytes.subarray(0, 3).equals(bom);
    const version = hash(binary ? createHash("sha256").update(bytes).digest("hex") : text, identity(stat));
    return { stat, text, bytes, withBom, version };
  } finally {
    closeSync(fd);
  }
}

async function checkedPath(ctx: FileContext, locator: string) {
  const { project, binding, excludedRoot } = ctx;
  check(
    binding.category === "workspace" &&
      binding.account === project.id &&
      (await currentProject(project, binding.domain, excludedRoot, ctx.office)).source === binding.source,
    "原工作区已变化"
  );
  const path = await resolveProjectPath(project.path, locator);
  check(!excludedLocation(path, excludedRoot), "该目录不在工作区内");
  check(
    !isProtectedSensitiveFile(locator, ctx.protectedFilePatterns).protected &&
      !isBlockedSensitiveHostPath({
        realTargetPath: path,
        dataDir: excludedRoot,
        protectedFilePatterns: ctx.protectedFilePatterns,
      }).blocked,
    "该文件受敏感文件安全策略保护，禁止自动外发或修改"
  );
  return path;
}

function fileDestination(ctx: FileContext, locator: string, withBom: boolean) {
  return hash("file", ctx.binding.source, ctx.project.id, ctx.project.path, locator, withBom);
}

export async function signedFile(ctx: FileContext, ref: SourceCheck) {
  const path = await checkedPath(ctx, ref.locator);
  const binary = officeTypes.test(ref.locator);
  if (!binary) {
    const current = snapshot(path);
    check(current.version === ref.version, "原文件版本已变化");
    return { ...current, path, binary };
  }
  const { project, binding, excludedRoot, office } = ctx;
  const text = requireItem(
    await verifyWorkspaceExcerpt(
      project,
      binding.source,
      ref.locator,
      ref.version,
      binding.domain,
      excludedRoot,
      office,
      ctx.exportOrigins
    ),
    "Office 文件版本、项目或读取范围已变化"
  );
  const current = snapshot(path, true);
  const stamp = officeStamp + identity(current.stat);
  check(
    (ref.stamp === stamp || ref.stamp === stamp + ":partial") &&
      hash(ref.stamp, createHash("sha256").update(current.bytes).digest("hex"), text) === ref.version,
    "Office 文件内容已变化"
  );
  return { ...current, path, text, binary };
}

export async function fileRoute(ctx: FileContext, ref: SourceCheck) {
  const current = await signedFile(ctx, ref);
  return fileDestination(ctx, ref.locator, current.withBom);
}

export async function verifyFileResult(ctx: FileContext, v: Verification) {
  const locator = requireItem(v.locator);
  check(/\.(?:md|mdx|txt|rst|csv|tsv|json|vmap|docx|xlsx|pptx)$/i.test(locator), "原文件位置不一致");
  const path = await checkedPath(ctx, locator);
  const binary = officeTypes.test(locator);
  const current = snapshot(path, binary);
  check(fileDestination(ctx, locator, current.withBom) === v.route, "原文件位置或编码标记不一致");
  if (binary) {
    check(ctx.office, "Office 访问已关闭");
    return officeDigest(current.bytes);
  }
  const { project, binding, excludedRoot, office } = ctx;
  check(
    await verify(
      project,
      binding.source,
      locator,
      current.version,
      binding.domain,
      excludedRoot,
      office,
      ctx.exportOrigins
    ),
    "无法核对文件成品"
  );
  return hash("file-result", current.text);
}

/** Stage beside the original. Never overwrite a file which appears during publication.
 * A failed copy may only put back that exact original, and only into a still-empty slot. */
function replace(path: string, area: string, version: string, expected: Buffer, binary: boolean) {
  const original = join(area, basename(path));
  const prior = snapshot(path, binary);
  check(prior.version === version, "原文件已变化");
  const staged = join(area, ".approved");
  const fd = openSync(staged, constants.O_WRONLY | constants.O_EXCL | constants.O_CREAT | noFollow, 0o600);
  try {
    writeFileSync(fd, expected);
    fchmodSync(fd, prior.stat.mode & 0o777);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  check(
    snapshot(staged, binary).bytes.equals(expected) && snapshot(path, binary).version === version,
    "暂存成品或原文件已变化"
  );
  renameSyncWithWinRetry(path, original);
  try {
    const saved = snapshot(original, binary);
    check(sameObject(prior.stat, saved.stat) && saved.bytes.equals(prior.bytes), "保全的原件不符");
    safeTarget(dirname(path));
    copyFileSync(staged, path, constants.COPYFILE_EXCL);
    const current = snapshot(path, binary);
    check(current.bytes.equals(expected), "文件成品未通过核验");
  } catch (error) {
    // Exclusive copy refuses concurrent edits, links or another writer's replacement.
    try {
      safeTarget(dirname(path));
      if (!existsSync(path) && existsSync(original)) {
        try {
          renameSyncWithWinRetry(original, path);
        } catch {
          copyFileSync(original, path, constants.COPYFILE_EXCL);
        }
      }
    } catch {
      /* Preserve both versions for manual recovery. */
    }
    throw error;
  }
}

export async function submitPatch(
  ctx: FileContext,
  m: DeliveryMaterial & { officePlan?: LiteFilePlan },
  ticket: string,
  permit: SubmitGate,
  signal: AbortSignal,
  trash: Trash
): Promise<Outcome> {
  ticketId.parse(ticket);
  const ref = m.refs[0];
  check(m.source === ctx.binding.source && ref.locator === m.target, "原工作区文件不匹配");
  const current = await signedFile(ctx, ref);
  const { path, binary, version } = current;
  let expected: Buffer;
  if (binary) {
    const plan = requireItem(m.officePlan, "缺少 Office 变更预览");
    const result = await renderOfficePlan(path, current.bytes, ref.version, plan.intent);
    check(
      result.preview === plan.preview && (await officeDigest(result.buffer)) === m.output,
      "Office 内容与审阅稿不一致"
    );
    expected = result.buffer;
  } else {
    const next = m.hunksPatch
      ? applyHunksPatch(current.text, m.hunksPatch)
      : applyPatch(current.text, requireItem(m.patch));
    if (/\.(?:json|vmap)$/i.test(path)) JSON.parse(next);
    expected = Buffer.concat([current.withBom ? bom : Buffer.alloc(0), Buffer.from(next)]);
    check(expected.length <= 256000 && hash("file-result", next) === m.output, "待写入文本与签发内容不一致");
  }
  await permit();
  signal.throwIfAborted();
  const area = join(dirname(path), ".veloom-original-" + ticket);
  safeTarget(dirname(path));
  check(snapshot(path, binary).version === version, "原件已变化，未写入");
  mkdirSync(area, { mode: 0o700 });
  const created = lstatSync(area);
  let published = false;
  try {
    replace(path, area, version, expected, binary);
    published = true;
  } finally {
    // Never trash another writer's substituted directory. If interrupted after the rename,
    // the original remains under the deterministic recovery name shown on the receipt.
    safeTarget(area);
    check(sameObject(created, lstatSync(area)), "原件保全位置已变化");
    if (published || !lstatSync(join(area, basename(path)), { throwIfNoEntry: false })) await trash(area);
  }
  const result = snapshot(path, binary);
  check(result.bytes.equals(expected), "文件已再次变更，请在原目录核对");
  return {
    status: "verified",
    result: binary ? await officeDigest(result.bytes) : hash("file-result", result.text),
  };
}
