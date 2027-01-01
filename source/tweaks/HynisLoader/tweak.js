// HynisLoader — JS port of the Objective-C substrate tweak
// Loads custom Minecraft PE renderer files from active resource packs
// The original source project: https://github.com/HynisDev/HynisLoader

const HL_NAME    = "HynisLoader";
const HL_VERSION = "1.4.3";
const HL_AUTHOR  = "congcq";
const BANNER_VISIBLE_SECONDS = 20.0;
const DEBUG = false;

function HLog(...args) { if (DEBUG) console.log(`[${HL_NAME}]`, ...args); }

// helpers
const C = ObjC.classes;
const NSString          = C.NSString;
const NSFileManager     = C.NSFileManager;
const NSJSONSerialization = C.NSJSONSerialization;
const NSData            = C.NSData;
const NSMutableAttributedString = C.NSMutableAttributedString;
const NSMutableDictionary       = C.NSMutableDictionary;
const NSArray           = C.NSArray;
const NSDictionary      = C.NSDictionary;
const NSNull            = C.NSNull;

const nstr = s => NSString.stringWithUTF8String_(String(s));
const jstr = o => (o && !o.isNull()) ? new ObjC.Object(o).toString() : null;
const jarr = a => {
  if (!a || a.isNull()) return null;
  const o = new ObjC.Object(a);
  const n = parseInt(o.count().toString());
  const out = [];
  for (let i = 0; i < n; i++) out.push(o.objectAtIndex_(i));
  return out;
};

const fm = () => NSFileManager.defaultManager();

function fileExists(p) { return fm().fileExistsAtPath_(nstr(p)) !== 0; }

function fileExistsIsDir(p) {
  const ptr = Memory.alloc(1); ptr.writeU8(0);
  const exists = fm().fileExistsAtPath_isDirectory_(nstr(p), ptr) !== 0;
  return { exists, isDir: ptr.readU8() !== 0 };
}

function contentsOfDir(p) {
  const a = fm().contentsOfDirectoryAtPath_error_(nstr(p), NULL);
  return a && !a.isNull() ? jarr(a) : null;
}

function fileSize(p) {
  const attrs = fm().attributesOfItemAtPath_error_(nstr(p), NULL);
  if (!attrs || attrs.isNull()) return -1;
  const o = new ObjC.Object(attrs);
  const s = o.objectForKey_(nstr("NSFileSize"));
  return s && !s.isNull() ? parseInt(s.toString()) : -1;
}

// paths
const _NSHomeDirectory = new NativeFunction(
  Module.findExportByName(null, "NSHomeDirectory"), "pointer", []);

function homeDir() {
  const p = _NSHomeDirectory();
  return p.isNull() ? null : new ObjC.Object(p).toString();
}

const getResourcePacksPath            = () => `${homeDir()}/Documents/games/com.mojang/resource_packs`;
const getDevelopmentResourcePacksPath = () => `${homeDir()}/Documents/games/com.mojang/development_resource_packs`;
const getGlobalPacksPath              = () => `${homeDir()}/Documents/games/com.mojang/minecraftpe/global_resource_packs.json`;

// caches
let packRootCache = {};                // uuid to path
let rendererPackIds = new Set();       // uuid
let activePacksCache = null;
let activePacksSize = -1;
let activePacksLastStatCheck = 0;
let resolvedRendererPathCache = {};
let packCacheRebuildScheduled = false;

let zlib_ok = false;
let z_inflateInit2_, z_inflate, z_inflateEnd;

function initZlib() {
  const f = Module.findExportByName(null, "inflateInit2_");
  if (!f) return false;
  z_inflateInit2_ = new NativeFunction(f, "int", ["pointer","int","pointer","int"]);
  z_inflate       = new NativeFunction(Module.findExportByName(null,"inflate"),  "int", ["pointer","int"]);
  z_inflateEnd    = new NativeFunction(Module.findExportByName(null,"inflateEnd"), "int", ["pointer"]);
  zlib_ok = true; return true;
}

function inflateRaw(data, expectedSize) {
  if (!zlib_ok && !initZlib()) return null;
  const stream = Memory.alloc(112);
  stream.writeByteArray(new Uint8Array(112));
  if (z_inflateInit2_(stream, -15, NULL, 112) !== 0) return null;
  const outBuf = Memory.alloc(expectedSize);
  const inBuf  = Memory.alloc(data.length);
  inBuf.writeByteArray(data);
  stream.writePointer(inBuf);
  stream.add(8).writeInt(data.length);
  stream.add(24).writePointer(outBuf);
  stream.add(32).writeInt(expectedSize);
  const r = z_inflate(stream, 4); // Z_FINISH
  z_inflateEnd(stream);
  return r === 1 ? new Uint8Array(outBuf.readByteArray(expectedSize)) : null;
}

// zip handler
function isArchivePack(p) {
  const l = p.toLowerCase();
  return l.endsWith(".zip") || l.endsWith(".mcpack") || l.endsWith(".mcaddon");
}

function parseCentralDir(data, count) {
  const entries = new Map();
  let off = 0;
  for (let i = 0; i < count && off + 46 <= data.length; i++) {
    if (!(data[off]===0x50 && data[off+1]===0x4b && data[off+2]===0x01 && data[off+3]===0x02)) break;
    const method     = data[off+10] | (data[off+11]<<8);
    const compSize   = (data[off+20]|(data[off+21]<<8)|(data[off+22]<<16)|(data[off+23]<<24)) >>> 0;
    const uncompSize = (data[off+24]|(data[off+25]<<8)|(data[off+26]<<16)|(data[off+27]<<24)) >>> 0;
    const nameLen    = data[off+28] | (data[off+29]<<8);
    const extraLen   = data[off+30] | (data[off+31]<<8);
    const commentLen = data[off+32] | (data[off+33]<<8);
    const localOff   = (data[off+42]|(data[off+43]<<8)|(data[off+44]<<16)|(data[off+45]<<24)) >>> 0;
    const name = String.fromCharCode.apply(null, data.slice(off+46, off+46+nameLen));
    entries.set(name, { method, compSize, uncompSize, localOff });
    off += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function parseZip(zipPath) {
  const size = fileSize(zipPath);
  if (size < 22) return null;
  const f = new File(zipPath, "rb");
  const scanSize = Math.min(size, 65558);
  f.seek(size - scanSize);
  const buf = new Uint8Array(f.readBytes(scanSize));
  f.close();
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0; i--) {
    if (buf[i]===0x50 && buf[i+1]===0x4b && buf[i+2]===0x05 && buf[i+3]===0x06) { eocd = i; break; }
  }
  if (eocd < 0) return null;
  const cdCount  = buf[eocd+10] | (buf[eocd+11]<<8);
  const cdOffset = (buf[eocd+16]|(buf[eocd+17]<<8)|(buf[eocd+18]<<16)|(buf[eocd+19]<<24)) >>> 0;
  const f2 = new File(zipPath, "rb");
  f2.seek(cdOffset);
  const cdData = new Uint8Array(f2.readBytes(size - cdOffset));
  f2.close();
  return parseCentralDir(cdData, cdCount);
}

function readZipEntryData(zipPath, entry) {
  const f = new File(zipPath, "rb");
  f.seek(entry.localOff);
  const hdr = new Uint8Array(f.readBytes(30));
  if (hdr.length < 30) { f.close(); return null; }
  const nameLen  = hdr[26] | (hdr[27]<<8);
  const extraLen = hdr[28] | (hdr[29]<<8);
  f.seek(entry.localOff + 30 + nameLen + extraLen);
  const compData = new Uint8Array(f.readBytes(entry.compSize));
  f.close();
  if (entry.method === 0) return compData;
  if (entry.method === 8) return inflateRaw(compData, entry.uncompSize);
  return null;
}

function readFileFromZip(zipPath, relPath) {
  const entries = parseZip(zipPath);
  if (!entries) return null;
  const e = entries.get(relPath);
  return e ? readZipEntryData(zipPath, e) : null;
}

function extractFileFromZip(zipPath, relPath) {
  const data = readFileFromZip(zipPath, relPath);
  if (!data) return null;
  const tmpDir = `${homeDir()}/tmp/hynisloader`;
  fm().createDirectoryAtPath_withIntermediateDirectories_attributes_error_(nstr(tmpDir), true, NULL, NULL);
  const base = relPath.split("/").pop();
  const tmp = `${tmpDir}/${Date.now()}_${Math.random().toString(36).slice(2)}_${base}`;
  try {
    const f = new File(tmp, "wb");
    f.writeBytes(data.buffer); f.flush(); f.close();
    return tmp;
  } catch (e) { return null; }
}

// pack scan
function dirPackHasRenderer(root) {
  if (fileExistsIsDir(`${root}/renderer`).isDir) return true;
  const spRoot = `${root}/subpacks`;
  if (!fileExistsIsDir(spRoot).isDir) return false;
  const subs = contentsOfDir(spRoot);
  if (!subs) return false;
  for (const s of subs) {
    const p = `${spRoot}/${jstr(s)}/renderer`;
    if (fileExistsIsDir(p).isDir) return true;
  }
  return false;
}

function archivePackHasRenderer(archive) {
  const entries = parseZip(archive);
  if (!entries) return false;
  for (const name of entries.keys()) {
    if (name.startsWith("renderer/")) return true;
    if (name.startsWith("subpacks/") && name.includes("/renderer/")) return true;
  }
  return false;
}

function readManifestFromDir(root) {
  const d = NSData.dataWithContentsOfFile_(nstr(`${root}/manifest.json`));
  if (!d || d.isNull()) return null;
  const j = NSJSONSerialization.JSONObjectWithData_options_error_(d, 0, NULL);
  return j && !j.isNull() ? new ObjC.Object(j) : null;
}

function readManifestFromZip(archive) {
  const bytes = readFileFromZip(archive, "manifest.json");
  if (!bytes) return null;
  const d = NSData.dataWithBytes_length_(bytes.buffer, bytes.length);
  const j = NSJSONSerialization.JSONObjectWithData_options_error_(d, 0, NULL);
  return j && !j.isNull() ? new ObjC.Object(j) : null;
}

function extractUUIDs(manifest) {
  const out = [];
  const header = manifest.objectForKey_(nstr("header"));
  if (header && !header.isNull()) {
    const u = header.objectForKey_(nstr("uuid"));
    if (u && !u.isNull()) out.push(jstr(u));
  }
  const mods = manifest.objectForKey_(nstr("modules"));
  if (mods && !mods.isNull()) {
    const arr = jarr(mods);
    if (arr) for (const m of arr) {
      const mo = new ObjC.Object(m);
      const u = mo.objectForKey_(nstr("uuid"));
      if (u && !u.isNull()) out.push(jstr(u));
    }
  }
  return out;
}

function buildPackRootCache() {
  const roots = [getResourcePacksPath(), getDevelopmentResourcePacksPath()];
  const cache = {};
  const rendererIds = new Set();

  for (const rootPath of roots) {
    const items = contentsOfDir(rootPath);
    if (!items) continue;
    const candidates = [];

    for (const it of items) {
      const name = jstr(it);
      const p = `${rootPath}/${name}`;
      const chk = fileExistsIsDir(p);
      if (chk.exists && chk.isDir) {
        candidates.push(name);
        const subs = contentsOfDir(p);
        if (subs) for (const s of subs) {
          const sp = jstr(s);
          if (fileExistsIsDir(`${p}/${sp}`).isDir) candidates.push(`${name}/${sp}`);
        }
      } else if (isArchivePack(name)) {
        candidates.push(name);
      }
    }

    for (const cand of candidates) {
      const full = `${rootPath}/${cand}`;
      let manifest = null, hasR = false;
      if (isArchivePack(full)) {
        manifest = readManifestFromZip(full);
        hasR = archivePackHasRenderer(full);
      } else {
        manifest = readManifestFromDir(full);
        hasR = dirPackHasRenderer(full);
      }
      if (!manifest) continue;
      for (const uuid of extractUUIDs(manifest)) {
        cache[uuid] = full;
        if (hasR) rendererIds.add(uuid);
      }
    }
  }

  packRootCache = cache;
  rendererPackIds = rendererIds;
  resolvedRendererPathCache = {};
  HLog(`Cache built: ${Object.keys(cache).length} ids (${rendererIds.size} with renderer)`);
}

function getActiveResourcePacks() {
  const now = Date.now();
  if (activePacksCache && (now - activePacksLastStatCheck) < 250) return activePacksCache;
  activePacksLastStatCheck = now;

  const globalPath = getGlobalPacksPath();
  const size = fileSize(globalPath);
  if (size < 0) return activePacksCache;
  if (activePacksCache && activePacksSize === size) return activePacksCache;

  const d = NSData.dataWithContentsOfFile_(nstr(globalPath));
  if (!d || d.isNull()) return activePacksCache;
  const j = NSJSONSerialization.JSONObjectWithData_options_error_(d, 0, NULL);
  if (!j || j.isNull()) return activePacksCache;
  const o = new ObjC.Object(j);
  if (!o.isKindOfClass_(NSArray)) return activePacksCache;

  activePacksCache = jarr(j);
  activePacksSize = size;
  resolvedRendererPathCache = {};

  if (!packCacheRebuildScheduled) {
    packCacheRebuildScheduled = true;
    setImmediate(() => { buildPackRootCache(); packCacheRebuildScheduled = false; });
  }
  return activePacksCache;
}

function findPackRoot(id) {
  const c = packRootCache[id];
  if (!c && !packCacheRebuildScheduled) {
    packCacheRebuildScheduled = true;
    setImmediate(() => { buildPackRootCache(); packCacheRebuildScheduled = false; });
  }
  return c;
}

function findFileInPack(relativePath) {
  const packs = getActiveResourcePacks();
  if (!packs) return null;

  if (relativePath in resolvedRendererPathCache) {
    const v = resolvedRendererPathCache[relativePath];
    if (v === null) return null;
    if (fileExists(v)) return v;
  }

  for (const pk of packs) {
    const po = new ObjC.Object(pk);
    const pidPtr = po.objectForKey_(nstr("pack_id"));
    if (!pidPtr || pidPtr.isNull()) continue;
    const pid = jstr(pidPtr);
    if (!rendererPackIds.has(pid)) continue;

    const root = findPackRoot(pid);
    if (!root) continue;
    const spPtr = po.objectForKey_(nstr("subpack"));
    const sp = spPtr && !spPtr.isNull() ? jstr(spPtr) : "default";

    if (isArchivePack(root)) {
      if (sp !== "default") {
        const t = extractFileFromZip(root, `subpacks/${sp}/${relativePath}`);
        if (t) { resolvedRendererPathCache[relativePath] = t; return t; }
      }
      if (sp === "default") {
        const t = extractFileFromZip(root, `subpacks/default/${relativePath}`);
        if (t) { resolvedRendererPathCache[relativePath] = t; return t; }
      }
      const t = extractFileFromZip(root, relativePath);
      if (t) { resolvedRendererPathCache[relativePath] = t; return t; }
      continue;
    }

    if (sp === "default") {
      const p = `${root}/subpacks/default/${relativePath}`;
      if (fileExists(p)) { resolvedRendererPathCache[relativePath] = p; return p; }
    } else {
      const p = `${root}/subpacks/${sp}/${relativePath}`;
      if (fileExists(p)) { resolvedRendererPathCache[relativePath] = p; return p; }
    }
    const p = `${root}/${relativePath}`;
    if (fileExists(p)) { resolvedRendererPathCache[relativePath] = p; return p; }
  }

  resolvedRendererPathCache[relativePath] = null;
  return null;
}

// fopen hook
function installFopenHook() {
  const addr = Module.findExportByName(null, "fopen");
  if (!addr) { HLog("fopen not found"); return; }
  Interceptor.attach(addr, {
    onEnter(args) {
      try {
        const path = args[0].readUtf8String();
        if (!path || !path.includes("data/renderer")) return;
        const idx = path.indexOf("/renderer/");
        if (idx < 0) return;
        const rel = path.substring(idx + 1);
        const resolved = findFileInPack(rel);
        if (resolved && fileExists(resolved)) {
          HLog(`Redirect: ${path} -> ${resolved}`);
          args[0] = Memory.allocUtf8String(resolved);
        }
      } catch (e) { HLog("fopen hook err: " + e); }
    }
  });
  HLog("fopen hooked");
}

// banner
let bannerLayer = null;

function findGameWindow() {
  const scenes = C.UIApplication.sharedApplication().connectedScenes();
  const it = scenes.objectEnumerator();
  let scene = null, s;
  while ((s = it.nextObject()) !== null) {
    if (s.isKindOfClass_(C.UIWindowScene)) {
      const st = s.activationState();
      if (st === 1 || st === 0) { scene = s; break; }
    }
  }
  if (!scene) {
    const it2 = scenes.objectEnumerator();
    while ((s = it2.nextObject()) !== null) {
      if (s.isKindOfClass_(C.UIWindowScene)) { scene = s; break; }
    }
  }
  if (!scene) return null;

  const wins = scene.windows();
  const wit = wins.objectEnumerator();
  let w;
  while ((w = wit.nextObject()) !== null) if (w.isKeyWindow()) return w;
  const wit2 = wins.objectEnumerator();
  while ((w = wit2.nextObject()) !== null) return w;
  return null;
}

function showBanner() {
  try {
    const win = findGameWindow();
    if (!win) return;

    if (bannerLayer) { bannerLayer.removeFromSuperlayer(); bannerLayer = null; }

    let fpsCap = 60;
    const fptr = Module.findExportByName(null, "HSFPS_EffectiveCap");
    if (fptr) fpsCap = new NativeFunction(fptr, "int", [])();

    const text = `${HL_NAME} v${HL_VERSION} by ${HL_AUTHOR} @ ${fpsCap}FPS`;
    const UIFont = C.UIFont;
    const fName = UIFont.systemFontOfSize_weight_(16.0, 0.3);
    const fVer  = UIFont.systemFontOfSize_weight_(15.0, 0.2);
    const fAuth = UIFont.systemFontOfSize_weight_(14.0, 0.0);

    const cName = C.UIColor.colorWithRed_green_blue_alpha_(0.31, 0.82, 0.77, 1.0);
    const cVer  = C.UIColor.colorWithRed_green_blue_alpha_(0.96, 0.88, 0.37, 1.0);
    const cAuth = C.UIColor.colorWithRed_green_blue_alpha_(0.70, 0.74, 0.85, 1.0);
    const cFps  = fpsCap > 60
      ? C.UIColor.colorWithRed_green_blue_alpha_(0.40, 0.85, 0.50, 1.0)
      : cAuth;

    const attr = NSMutableAttributedString.alloc().init();
    const append = (str, font, color) => {
      const dict = NSDictionary.dictionaryWithObjects_forKeys_(
        NSArray.arrayWithObjects_(font, color, NULL),
        NSArray.arrayWithObjects_(nstr("NSFont"), nstr("NSColor"), NULL));
      attr.appendAttributedString_(
        C.NSAttributedString.alloc().initWithString_attributes_(nstr(str), dict));
    };
    append(HL_NAME, fName, cName);
    append(` v${HL_VERSION}`, fVer, cVer);
    append(` by ${HL_AUTHOR}`, fAuth, cAuth);
    append(` @ ${fpsCap}FPS`, fVer, cFps);

    const sizeAttr = NSDictionary.dictionaryWithObject_forKey_(fName, nstr("NSFont"));
    const sz = nstr(text).sizeWithAttributes_(sizeAttr);
    const tw = Number(sz.width), th = Number(sz.height);

    const padX = 18, padY = 8;
    const pillW = tw + padX * 2, pillH = th + padY * 2;

    const wb = win.bounds();
    const winW = Number(wb.size.width), winH = Number(wb.size.height);
    const pillX = (winW - pillW) / 2;
    const pillY = winH - 16 - pillH;

    const container = C.CALayer.layer();
    container.setFrame_({ origin:{x:pillX,y:pillY}, size:{width:pillW,height:pillH} });
    container.setOpacity_(0);

    const bg = C.CALayer.layer();
    bg.setFrame_({ origin:{x:0,y:0}, size:{width:pillW,height:pillH} });
    bg.setBackgroundColor_(C.UIColor.colorWithRed_green_blue_alpha_(0.05,0.07,0.10,0.78).CGColor());
    bg.setCornerRadius_(14.0);
    bg.setBorderWidth_(1.0);
    bg.setBorderColor_(C.UIColor.colorWithRed_green_blue_alpha_(0.31,0.82,0.77,0.55).CGColor());
    container.addSublayer_(bg);

    const tl = C.CATextLayer.layer();
    tl.setContentsScale_(2.0);
    tl.setFrame_({ origin:{x:padX,y:padY}, size:{width:pillW-padX*2,height:pillH-padY*2} });
    tl.setAlignmentMode_("center");
    tl.setWrapped_(false);
    tl.setString_(attr);
    container.addSublayer_(tl);

    win.layer().addSublayer_(container);
    bannerLayer = container;

    // Fade in
    const aIn = C.CABasicAnimation.animationWithKeyPath_(nstr("opacity"));
    aIn.setFromValue_(0); aIn.setToValue_(1); aIn.setDuration_(0.45);
    container.addAnimation_forKey_(aIn, nstr("fadeIn"));
    container.setOpacity_(1);

    setTimeout(() => {
      try {
        const aOut = C.CABasicAnimation.animationWithKeyPath_(nstr("opacity"));
        aOut.setFromValue_(1); aOut.setToValue_(0); aOut.setDuration_(0.6);
        container.addAnimation_forKey_(aOut, nstr("fadeOut"));
        container.setOpacity_(0);
        setTimeout(() => {
          if (bannerLayer) { bannerLayer.removeFromSuperlayer(); bannerLayer = null; }
        }, 700);
      } catch (e) { HLog("banner out err: " + e); }
    }, BANNER_VISIBLE_SECONDS * 1000);
  } catch (e) { HLog("banner err: " + e); }
}

// entry point
setImmediate(() => buildPackRootCache());
installFopenHook();
setTimeout(showBanner, 1000);