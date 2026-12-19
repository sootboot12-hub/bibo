// Maintainer command. Only stage the reviewed data in the local working tree.
import { writeFile } from 'node:fs/promises';
import { catalogFile, readCatalog, readSubmission } from './listings.mjs';

const number = process.argv[2];
if (!number || process.argv.length !== 3) throw new Error('Usage: node mcp/review-game.mjs ISSUE_NUMBER');
const game = await readSubmission(number);
const games = await readCatalog();
games.push(game);
await writeFile(catalogFile, JSON.stringify(games, null, 2) + '\n');
console.log('Updated games/catalog.json locally. Review the diff and play-test before committing.');
