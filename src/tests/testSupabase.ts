import { supabaseAdmin } from '../lib/supabaseClient.js';

async function main() {
  console.log('Testing Supabase connection...');

  const { data, error } = await supabaseAdmin
    .from('artists')
    .select('*')
    .limit(5);

  if (error) {
    console.error('Supabase error:', error);
    process.exit(1);
  }

  console.log('Success! Sample artists rows:', data);
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
