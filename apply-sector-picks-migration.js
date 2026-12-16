import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createClient } from '@supabase/supabase-js';
import dotenv from 'dotenv';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, '.env') });

const supabaseUrl = process.env.SUPABASE_URL;
const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_KEY;

if (!supabaseUrl || !supabaseKey) {
  console.error('Missing SUPABASE_URL or service-role key in backend/.env');
  process.exit(1);
}

const supabase = createClient(supabaseUrl, supabaseKey);

(async () => {
  try {
    const migrationPath = path.join(__dirname, 'sql', '012_category_sector_picks.sql');
    const sql = fs.readFileSync(migrationPath, 'utf8');
    const { error } = await supabase.rpc('exec_sql', { sql });

    if (error) {
      console.error(`Migration failed: ${error.message}`);
      process.exit(1);
    }

    console.log('Top ten sector picks migration applied successfully.');
  } catch (error) {
    console.error(`Migration failed: ${error.message}`);
    process.exit(1);
  }
})();
