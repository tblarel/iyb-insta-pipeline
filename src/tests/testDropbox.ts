import { dbx } from '../lib/dropboxClient.js';

async function main() {
  console.log('Testing Dropbox connection...');

  try {
    const response = await dbx.filesListFolder({
      path: '', // root visible to this app
      recursive: false,
    });

    console.log('Entries under app root:');
    for (const entry of response.result.entries) {
      console.log(`- ${entry['.tag']}: ${entry.name}`);
    }
  } catch (err) {
    console.error('Dropbox error:', err);
    process.exit(1);
  }

  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
