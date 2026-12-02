// Once a week, lists the MediaWiki: pages on femiwiki.com that the newest
// image no longer reads, against the image production runs. A run whose
// images and page list are all the ones the last run compared stops early, so
// an unchanged week leaves nothing new to read.
//
// The key of what was compared names an artifact, which outlives the 7 days
// an Actions cache entry would.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type * as Core from "@actions/core";
import type { context as Context, getOctokit } from "@actions/github";
import { listPages, report } from "./stale-messages.mts";

const API = "https://femiwiki.com/api.php";
const INFRA_LOCALS =
	"https://raw.githubusercontent.com/femiwiki/infra/main/docker/locals.tf";
const REPOSITORY = "femiwiki/femiwiki";

const need = (env: NodeJS.ProcessEnv, name: string) => {
	const value = env[name];
	if (!value) throw new Error(`${name} is not set`);
	return value;
};

const ok = async (url: string, init?: RequestInit) => {
	const res = await fetch(url, init);
	if (!res.ok) throw new Error(`${res.status} from ${url}`);
	return res;
};

// The image is public, so an anonymous pull token reads its manifest
const digestOf = async (tag: string) => {
	const { token } = await (
		await ok(`https://ghcr.io/token?scope=repository:${REPOSITORY}:pull`)
	).json();
	const res = await ok(`https://ghcr.io/v2/${REPOSITORY}/manifests/${tag}`, {
		method: "HEAD",
		headers: {
			Authorization: `Bearer ${token}`,
			Accept: [
				"application/vnd.oci.image.index.v1+json",
				"application/vnd.docker.distribution.manifest.list.v2+json",
				"application/vnd.oci.image.manifest.v1+json",
				"application/vnd.docker.distribution.manifest.v2+json",
			].join(", "),
		},
	});
	const digest = res.headers.get("docker-content-digest");
	if (!digest) throw new Error(`ghcr.io gave no digest for ${tag}`);
	return digest;
};

// /srv/femiwiki.com out of an image, into dir
const copyOut = (image: string, dir: string) => {
	execFileSync("docker", ["pull", "-q", image], { stdio: "ignore" });
	const c = execFileSync("docker", ["create", image], {
		encoding: "utf8",
	}).trim();
	try {
		execFileSync("docker", ["cp", "-q", `${c}:/srv/femiwiki.com`, dir]);
	} finally {
		execFileSync("docker", ["rm", c], { stdio: "ignore" });
	}
};

export default async ({
	core,
	context,
	github,
	env,
}: {
	core: typeof Core;
	context: typeof Context;
	github: ReturnType<typeof getOctokit>;
	env: NodeJS.ProcessEnv;
}) => {
	const temp = need(env, "RUNNER_TEMP");
	const deployedTag = (await (await ok(INFRA_LOCALS)).text()).match(
		/ghcr\.io\/femiwiki\/femiwiki:([^"]+)/,
	)?.[1];
	if (!deployedTag) throw new Error(`No femiwiki image in ${INFRA_LOCALS}`);
	const newTag = env.NEW_TAG || "latest";
	const [oldDigest, newDigest, pages] = await Promise.all([
		digestOf(deployedTag),
		digestOf(newTag),
		listPages(API),
	]);

	const key = createHash("sha256")
		.update(JSON.stringify([oldDigest, newDigest, [...pages].sort()]))
		.digest("hex")
		.slice(0, 16);
	const name = `stale-messages-${key}`;
	const { data } = await github.rest.actions.listArtifactsForRepo({
		...context.repo,
		name,
	});
	const seen = data.artifacts.find((a) => !a.expired);
	// A run by hand always compares, for a tag of its own or to read again
	if (seen && context.eventName === "schedule") {
		core.info(
			`The images and the ${pages.length} pages are the ones run ${seen.workflow_run?.id} compared, so there is nothing new.`,
		);
		return;
	}

	const deployed = `ghcr.io/${REPOSITORY}:${deployedTag}`;
	const newest = `ghcr.io/${REPOSITORY}:${newTag}`;
	copyOut(deployed, join(temp, "old"));
	copyOut(newest, join(temp, "new"));
	const table = report(join(temp, "old"), join(temp, "new"), pages);
	writeFileSync(join(temp, "stale.md"), `${table}\n`);
	await core.summary
		.addRaw(
			`MediaWiki: pages on femiwiki.com, \`${deployed}\` against \`${newest}\`:\n\n${table}\n`,
		)
		.write();
	const n = table.match(/\| (removed|unread) \|/g)?.length ?? 0;
	if (n > 0) {
		core.warning(
			`${n} MediaWiki: pages hold a customisation ${newest} no longer reads. See the job summary.`,
		);
	}
	core.setOutput("artifact", name);
};
