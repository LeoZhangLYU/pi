import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { enrollLocal } from "../src/hosts/local-admission.ts";

const [action, confirmation, mode, ...roots] = process.argv.slice(2);
const data = process.env.P2_DATA_DIR;
if (
	!data ||
	!isAbsolute(data) ||
	action !== "enroll" ||
	confirmation !== "--checked-host-owner-release-processes-billing" ||
	!["--cli-only", "--trusted-web"].includes(mode ?? "") ||
	!roots.length ||
	roots.some((root) => !isAbsolute(root))
) {
	throw new Error(
		"仅限离线核对身份、发布、残留进程、凭据及费用后执行。指定 P2_DATA_DIR 和 enroll --checked-host-owner-release-processes-billing (--cli-only | --trusted-web) <业务目录绝对路径>…；业务命令将限制在这些目录并禁网。重新建立信任会作废旧授权。",
	);
}
const seal = await enrollLocal(data, fileURLToPath(new URL("../", import.meta.url)), {
	roots,
	web: mode === "--trusted-web",
});
console.log(`P2_SYSTEM_LOCAL_SEAL=${seal}`);
