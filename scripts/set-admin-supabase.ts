/**
 * Script to grant Admin privileges to a Supabase User
 * 
 * Usage:
 *   npx tsx scripts/set-admin-supabase.ts <user-email-or-id>
 */

import { createClient } from '@supabase/supabase-js';

const SUPABASE_URL = process.env.VITE_SUPABASE_URL;
const SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!SUPABASE_URL) {
  console.error('VITE_SUPABASE_URL is required.');
  process.exit(1);
}
if (!SERVICE_ROLE_KEY) {
  console.error('SUPABASE_SERVICE_ROLE_KEY is required.');
  process.exit(1);
}

const target = process.argv[2];

if (!target) {
  console.log('Usage: npx tsx scripts/set-admin-supabase.ts <user-email-or-id>');
  process.exit(1);
}

const supabase = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
  auth: { persistSession: false },
});

async function main() {
  console.log(`🔍 Finding user with: ${target}...`);

  // Try searching profiles by email or id
  let query = supabase.from('profiles').select('*');
  if (target.includes('@')) {
    query = query.ilike('email', target.trim());
  } else {
    query = query.eq('id', target.trim());
  }

  const { data: profiles, error } = await query;

  if (error || !profiles || profiles.length === 0) {
    console.error('❌ User profile not found in Supabase:', error?.message || 'No profile matches');
    process.exit(1);
  }

  const user = profiles[0];
  console.log(`Found user: ${user.name || user.email} (ID: ${user.id})`);

  const { error: updateError } = await supabase
    .from('profiles')
    .update({
      admin: true,
      updated_at: new Date().toISOString(),
    })
    .eq('id', user.id);

  if (updateError) {
    console.error('❌ Failed to update profile to admin:', updateError.message);
    process.exit(1);
  }

  console.log(`\n✅ Successfully granted Admin privileges to:`);
  console.log(`   - Email: ${user.email}`);
  console.log(`   - User ID: ${user.id}`);
  console.log(`   - Admin: true`);
  console.log('\n🎉 Simply refresh your browser tab on Aetheio to access the Admin Panel!');
}

main().catch(console.error);
