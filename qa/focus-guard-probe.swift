// The sampler behind qa/focus-guard.mjs. It watches one process tree (the QA suite that started it, and every
// process that suite starts) and prints one line per sample:
//   S <samples so far>
//   V {"t": epoch ms, "kind": "frontmost" | "window" | "dock", "detail": "..."}
// A violation is a process of that tree that is the frontmost app, that is a regular (Dock) app, or that owns a
// window on screen that intersects a display. Activations between two samples are caught too, from the
// workspace's own activation notifications.
//
//   probe --root <pid> [--out <file>] [--match <path prefix>] [--interval <ms>] [--once]
//   probe --plant <ms>   (the guard's selftest only: a 200x100 window in a screen corner that activates itself)
import AppKit
import CoreGraphics
import Darwin
import Foundation

let args = CommandLine.arguments

func value(_ flag: String) -> String? {
  guard let i = args.firstIndex(of: flag), i + 1 < args.count else { return nil }
  return args[i + 1]
}
// --out <file>: lines go to a file, so a suite blocked in a synchronous call never stalls the sampler
if let out = value("--out"), freopen(out, "a", stdout) == nil { exit(2) }
setvbuf(stdout, nil, _IOLBF, 0)

// ----- the planted case for --selftest: a tiny app that takes focus and shows a window, then gives focus back
if let ms = value("--plant").flatMap(Double.init) {
  let previous = NSWorkspace.shared.frontmostApplication
  let app = NSApplication.shared
  app.setActivationPolicy(.regular)
  let frame = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 800, height: 600)
  let win = NSWindow(contentRect: NSRect(x: frame.maxX - 210, y: frame.minY + 10, width: 200, height: 100), styleMask: [.borderless], backing: .buffered, defer: false)
  win.backgroundColor = .systemOrange
  win.orderFrontRegardless()
  app.activate(ignoringOtherApps: true)
  DispatchQueue.main.asyncAfter(deadline: .now() + ms / 1000) {
    win.orderOut(nil)
    if let prev = previous, prev.processIdentifier != getpid() {
      app.yieldActivation(to: prev)
      prev.activate(options: [])
    }
    exit(0)
  }
  app.run()
}

guard let root = value("--root").flatMap(Int32.init) else {
  FileHandle.standardError.write("usage: probe --root <pid> [--match <prefix>] [--interval <ms>] [--once]\n".data(using: .utf8)!)
  exit(2)
}
let match = value("--match")
let interval = (value("--interval").flatMap(Double.init) ?? 100) / 1000
let once = args.contains("--once")
let me = getpid()
let start = Date()

/** every process as (pid, parent) */
func processes() -> [(Int32, Int32)] {
  var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_ALL, 0]
  var size = 0
  if sysctl(&mib, 4, nil, &size, nil, 0) != 0 { return [] }
  let count = size / MemoryLayout<kinfo_proc>.stride + 16
  var list = [kinfo_proc](repeating: kinfo_proc(), count: count)
  size = count * MemoryLayout<kinfo_proc>.stride
  if sysctl(&mib, 4, &list, &size, nil, 0) != 0 { return [] }
  return list.prefix(size / MemoryLayout<kinfo_proc>.stride).map { ($0.kp_proc.p_pid, $0.kp_eproc.e_ppid) }
}

func path(of pid: Int32) -> String {
  var buf = [CChar](repeating: 0, count: 4096)
  return proc_pidpath(pid, &buf, UInt32(buf.count)) > 0 ? String(cString: buf) : ""
}

/** the suite's processes: descendants of root, any process seen as one before (in case it was re-parented), and processes running from the match path */
var seen = Set<Int32>()
func tree() -> Set<Int32> {
  let all = processes()
  var children: [Int32: [Int32]] = [:]
  for (pid, parent) in all { children[parent, default: []].append(pid) }
  var out = Set<Int32>()
  var stack = [root]
  while let p = stack.popLast() {
    for c in children[p] ?? [] where !out.contains(c) {
      out.insert(c)
      stack.append(c)
    }
  }
  let alive = Set(all.map { $0.0 })
  seen = seen.intersection(alive)
  out.formUnion(seen)
  if let m = match {
    for (pid, _) in all where !out.contains(pid) && path(of: pid).hasPrefix(m) { out.insert(pid) }
  }
  out.remove(me)
  seen.formUnion(out)
  return out
}

func emit(_ kind: String, _ detail: String) {
  let t = Int(Date().timeIntervalSince1970 * 1000)
  let obj: [String: Any] = ["t": t, "kind": kind, "detail": detail]
  if let data = try? JSONSerialization.data(withJSONObject: obj), let s = String(data: data, encoding: .utf8) { print("V " + s) }
}

func name(_ pid: Int32) -> String {
  NSRunningApplication(processIdentifier: pid)?.localizedName ?? (path(of: pid) as NSString).lastPathComponent
}

func displays() -> [CGRect] {
  var n: UInt32 = 0
  CGGetActiveDisplayList(0, nil, &n)
  var ids = [CGDirectDisplayID](repeating: 0, count: Int(n))
  CGGetActiveDisplayList(n, &ids, &n)
  return ids.prefix(Int(n)).map { CGDisplayBounds($0) }
}

var reported = Set<String>()
/** each distinct violation is reported once per second at most, so a stuck one does not flood the log */
func report(_ kind: String, _ key: String, _ detail: String) {
  let slot = "\(kind):\(key):\(Int(Date().timeIntervalSince(start)))"
  if reported.insert(slot).inserted { emit(kind, detail) }
}

var samples = 0
var current = tree()

// activations between samples
NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: nil) { note in
  guard let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication else { return }
  let pid = app.processIdentifier
  if current.contains(pid) || tree().contains(pid) {
    report("frontmost", "\(pid)", "\(app.localizedName ?? "?") (pid \(pid)) became the active app")
  }
}

func sample() {
  current = tree()
  if let front = NSWorkspace.shared.frontmostApplication, current.contains(front.processIdentifier) {
    report("frontmost", "\(front.processIdentifier)", "\(front.localizedName ?? "?") (pid \(front.processIdentifier)) is the frontmost app")
  }
  for pid in current {
    if let app = NSRunningApplication(processIdentifier: pid), app.activationPolicy == .regular {
      report("dock", "\(pid)", "\(app.localizedName ?? "?") (pid \(pid)) is a regular app with a Dock icon")
    }
  }
  let screens = displays()
  if let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] {
    for w in list {
      guard let pid = (w[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value, current.contains(pid) else { continue }
      guard let b = w[kCGWindowBounds as String] as? NSDictionary, let rect = CGRect(dictionaryRepresentation: b) else { continue }
      let alpha = (w[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1
      let layer = (w[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0
      if alpha <= 0 || rect.width < 2 || rect.height < 2 { continue }
      guard screens.contains(where: { $0.intersects(rect) }) else { continue }
      let id = (w[kCGWindowNumber as String] as? NSNumber)?.intValue ?? 0
      report("window", "\(id)", "\(name(pid)) (pid \(pid)) window \(id) on screen at \(Int(rect.minX)),\(Int(rect.minY)) \(Int(rect.width))x\(Int(rect.height)) layer \(layer)")
    }
  }
  samples += 1
  print("S \(samples)")
}

if once {
  sample()
  exit(0)
}
// stops on a signal, or once the suite's root process is gone
signal(SIGPIPE, SIG_IGN)
while true {
  sample()
  if kill(root, 0) != 0 { exit(0) }
  RunLoop.current.run(until: Date(timeIntervalSinceNow: interval))
}
