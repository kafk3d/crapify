import { makeBug } from './plant.ts';
import type { Repo } from './repo.ts';
import type { Bug } from './types.ts';

/** Bugs this team has fixed before, brought back by undoing the fix. */
export async function historyBugs(repo: Repo, limit: number): Promise<Bug[]> {
	const bugs: Bug[] = [];
	for (const { commit, subject } of await repo.fixCommits()) {
		if (bugs.length >= limit) break;
		const changes = await repo.undo(commit);
		if (!changes) continue;
		const { file, before, after } = changes[0]!;
		const a = before.split('\n');
		const b = after.split('\n');
		const line = a.findIndex((text, i) => text !== b[i]) + 1;
		bugs.push(
			makeBug(
				'history',
				{
					operator: 'regression',
					title: `Old bug is back: ${subject}`,
					why: `Undoes ${commit.slice(0, 7)}, which already fixed this once.`,
					file,
					line: line || a.length,
					symbol: ''
				},
				changes
			)
		);
	}
	return bugs;
}
