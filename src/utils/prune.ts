import * as Djs from "discord.js";
import db from "../database";
import { getTranslation } from "../i18n";
import {
	COMMAND_MODES,
	type IgnoreFollow,
	PRUNE_INTERVAL,
	PRUNED_LISTS,
	type RemovedRef,
	type Translation,
} from "../interfaces";
import { runWithConcurrency } from "./concurrency";
import { discordLogs } from "./index";

/** Remove ids from the lists of one mode (`data` is updated). Returns the removed references. */
function pruneLists(
	data: IgnoreFollow,
	mode: RemovedRef["mode"],
	ids: Set<string>
): RemovedRef[] {
	const isDead = (id: string) => ids.has(id);
	const isAlive = (id: string) => !ids.has(id);
	const roleIns = data.onlyRoleIn ?? [];
	const aliveRoleIns = roleIns.filter((r) => isAlive(r.roleId));
	const list = "onlyRoleIn";

	const refs: RemovedRef[] = [
		...PRUNED_LISTS.flatMap((key) =>
			(data[key] ?? []).filter(isDead).map((id) => ({ id, list: key, mode }))
		),
		...roleIns
			.filter((r) => isDead(r.roleId))
			.map((r) => ({ channelIds: r.channelIds, id: r.roleId, list, mode }) as const),
		...aliveRoleIns.flatMap(({ roleId, channelIds }) => {
			const removed: RemovedRef[] = channelIds
				.filter(isDead)
				.map((id) => ({ id, list, mode, roleId }));
			// The role still exists, but its entry is dropped with its last channel
			if (removed.length > 0 && removed.length === channelIds.length)
				removed.push({ emptied: true, id: roleId, list, mode });
			return removed;
		}),
	];

	for (const key of PRUNED_LISTS) data[key] = (data[key] ?? []).filter(isAlive);
	data.onlyRoleIn = aliveRoleIns
		.map((r) => ({ ...r, channelIds: r.channelIds.filter(isAlive) }))
		.filter((r) => r.channelIds.length > 0);
	return refs;
}

/**
 * Remove ids (roles, channels, threads…) from every follow/ignore list of a guild.
 * Returns the removed references.
 */
export function removeTrackedIds(guildId: string, ids: Set<string>): RemovedRef[] {
	if (ids.size === 0) return [];
	const removed = COMMAND_MODES.flatMap((mode) => {
		const data = db.settings.get(guildId, mode) as IgnoreFollow | undefined;
		if (!data) return [];
		const refs = pruneLists(data, mode, ids);
		if (refs.length > 0) db.settings.set(guildId, data, mode);
		return refs;
	});
	for (const id of ids) db.forgetMessage(guildId, id);
	return removed;
}

/** Every role and channel id used in the follow/ignore lists of a guild */
function referencedIds(guildId: string) {
	const modes = COMMAND_MODES.flatMap(
		(mode) => (db.settings.get(guildId, mode) as IgnoreFollow | undefined) ?? []
	);
	const roleIns = modes.flatMap((data) => data.onlyRoleIn ?? []);
	const idsOf = (key: (typeof PRUNED_LISTS)[number]) =>
		modes.flatMap((data) => data[key] ?? []);
	return {
		channels: new Set([
			...idsOf("channel"),
			...idsOf("category"),
			...idsOf("forum"),
			...idsOf("thread"),
			...roleIns.flatMap((r) => r.channelIds),
		]),
		roles: new Set([...idsOf("role"), ...roleIns.map((r) => r.roleId)]),
	};
}

/** Role still in the guild: its name, in a code block to never ping it */
function roleLabel(guild: Djs.Guild, id: string) {
	const name = guild.roles.cache.get(id)?.name.replaceAll("`", "'");
	return Djs.inlineCode(name ? `${name} (${id})` : id);
}

/** What was removed, from which list and why */
function describeRemoved(guild: Djs.Guild, ul: Translation, ref: RemovedRef) {
	const { id, list, mode, roleId } = ref;
	const isRole = list === "role" || (list === "onlyRoleIn" && !roleId);
	const kind = isRole ? "role" : list === "onlyRoleIn" ? "any" : list;
	const listName =
		list === "onlyRoleIn"
			? ul(`panel.lists.roleInTitle.${mode}`)
			: ul(`panel.lists.${mode}.${isRole ? "roles" : "channels"}`);
	let reason: string;
	if (!isRole) reason = ul("logs.prunedDetail.reason.unknownChannel");
	else if (ref.emptied) reason = ul("logs.prunedDetail.reason.emptied");
	else if (ref.channelIds)
		reason = ul("logs.prunedDetail.reason.roleIn", { count: ref.channelIds.length });
	else reason = ul("logs.prunedDetail.reason.role");

	const label = isRole ? roleLabel(guild, id) : Djs.inlineCode(id);
	const item = `${ul(`logs.prunedDetail.kind.${kind}`)} ${label}`;
	return roleId
		? ul("logs.prunedDetail.itemFor", {
				item,
				list: listName,
				reason,
				role: roleLabel(guild, roleId),
			})
		: ul("logs.prunedDetail.item", { item, list: listName, reason });
}

/** Group lines in messages under Discord's length limit */
function splitLines(lines: string[], max = 2000) {
	const messages: string[] = [];
	for (const line of lines) {
		const last = messages.at(-1);
		if (last !== undefined && last.length + line.length < max)
			messages[messages.length - 1] = `${last}\n${line}`;
		else messages.push(line);
	}
	return messages;
}

/**
 * Remove from the configuration the roles and channels deleted while the bot was offline.
 * A channel is only removed when Discord answers "Unknown Channel" for it.
 */
export async function pruneGuild(guild: Djs.Guild): Promise<number> {
	const { roles, channels } = referencedIds(guild.id);
	if (roles.size === 0 && channels.size === 0) return 0;

	const [guildRoles, guildChannels] = await Promise.all([
		guild.roles.fetch(),
		guild.channels.fetch(),
	]);
	const dead = new Set<string>();
	for (const id of roles) if (!guildRoles.has(id)) dead.add(id);

	// Threads (archived ones included) aren't in the channel list: check them one by one
	const unknown = [...channels].filter(
		(id) => !guildChannels.has(id) && !guild.channels.cache.has(id)
	);
	const results = await runWithConcurrency(
		unknown.map((id) => () => guild.channels.fetch(id)),
		3
	);
	results.forEach((result, i) => {
		if (
			result.status === "rejected" &&
			result.reason instanceof Djs.DiscordAPIError &&
			result.reason.code === Djs.RESTJSONErrorCodes.UnknownChannel
		)
			dead.add(unknown[i]);
	});

	// The bot may have left the guild meanwhile: don't recreate its data
	if (!guild.client.guilds.cache.has(guild.id) || !db.settings.has(guild.id)) return 0;
	const removed = removeTrackedIds(guild.id, dead);
	if (removed.length > 0) {
		const ul = getTranslation(guild.id, { locale: guild.preferredLocale });
		const details = removed.map((ref) => describeRemoved(guild, ul, ref));
		console.info(`[Prune] ${guild.name} (${guild.id}):\n${details.join("\n")}`);
		const lines = [ul("logs.pruned", { count: dead.size }), ...details];
		for (const message of splitLines(lines))
			await discordLogs(guild.id, guild.client, false, message);
	}
	return removed.length;
}

async function pruneAllGuilds(client: Djs.Client) {
	let total = 0;
	for (const guild of client.guilds.cache.values()) {
		if (!guild.available) continue;
		try {
			total += await pruneGuild(guild);
		} catch (error) {
			console.warn(`[Prune] Failed for guild ${guild.id}`, error);
		}
	}
	console.info(`[Prune] ${total} deleted reference(s) removed.`);
}

/** Prune once now, then every day. */
export function schedulePrune(client: Djs.Client) {
	void pruneAllGuilds(client);
	setInterval(() => void pruneAllGuilds(client), PRUNE_INTERVAL).unref();
}
