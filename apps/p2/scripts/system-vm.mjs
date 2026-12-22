// 每条 pi-env 连接独占一台无网卡、无共享目录的临时虚拟机。
import { createHash, hash } from "node:crypto";
import { createReadStream, readFileSync } from "node:fs";
import { join } from "node:path";
import { loadAssetManifest, loadGuestAssets, VM } from "@earendil-works/gondolin";

const [image, digest, daemon, role, serve, flag, token] = process.argv.slice(2);
if (serve !== "serve" || flag !== "--token" || !/^[a-f0-9]{32}$/.test(token))
	throw new Error("Invalid daemon arguments");
if (!["business", "manager", "developer", "reviewer", "operator"].includes(role))
	throw new Error("Invalid isolation role");
const abort = new AbortController();
const stop = () => abort.abort();
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
process.stdin.once("end", stop);
process.stdout.once("error", stop);
if (hash("sha256", readFileSync(join(image, "manifest.json"))) !== digest) throw new Error("Guest manifest changed");
const assets = loadGuestAssets(image);
const manifest = loadAssetManifest(image);
for (const [name, path] of [
	["kernel", assets.kernelPath],
	["initramfs", assets.initrdPath],
	["rootfs", assets.rootfsPath],
]) {
	const checksum = createHash("sha256");
	for await (const chunk of createReadStream(path, { signal: abort.signal })) checksum.update(chunk);
	if (checksum.digest("hex") !== manifest?.checksums?.[name]) throw new Error(`Guest ${name} checksum mismatch`);
}
const vm = await VM.create({
	sandbox: {
		vmm: "qemu",
		qemuPath: "/usr/bin/qemu-system-x86_64",
		accel: "kvm",
		imagePath: assets,
		netEnabled: false,
		autoRestart: false,
	},
	vfs: null,
	rootfs: { mode: "memory" },
	memory: "384M",
	cpus: 1,
	sessionLabel: `p2-${role}`,
	startTimeoutMs: 15000,
});
try {
	abort.signal.throwIfAborted();
	await vm.fs.writeFile("/opt/pi-env", readFileSync(daemon));
	const writable = role === "business" || role === "developer";
	const setup = await vm.exec(
		`chmod 755 /opt/pi-env && mkdir /workspace && ${writable ? "chown nobody /workspace" : "chmod 555 /workspace"}`,
	);
	if (setup.exitCode !== 0) throw new Error("Cannot initialize VM workspace");
	// su 先降权，再清空登录环境；令牌只用于此次父子进程的协议握手。
	const command = `exec /bin/setpriv --no-new-privs /usr/bin/env -i HOME=/workspace PATH=/usr/bin:/bin LANG=C.UTF-8 /opt/pi-env serve --token ${token}`;
	const child = vm.exec(["/bin/su", "-s", "/bin/sh", "nobody", "-c", command], {
		cwd: "/workspace",
		stdin: process.stdin,
		stdout: process.stdout,
		stderr: "ignore",
		signal: abort.signal,
	});
	const result = await child.result;
	process.exitCode = result.exitCode;
} catch (error) {
	if (!abort.signal.aborted) throw error;
} finally {
	await vm.close();
}
