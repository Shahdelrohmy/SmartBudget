/**
 * Gives (or takes away) the admin role in the database from MONGODB_URI.
 *
 *   npm run make-admin -- you@example.com
 *   npm run make-admin -- you@example.com --revoke
 *
 * The role cannot be changed through the API, only with this script.
 */
import 'dotenv/config';
import mongoose from 'mongoose';
import { User } from '../src/models/User.js';

const email = process.argv[2]?.toLowerCase();
const revoke = process.argv.includes('--revoke');
if (!email || email.startsWith('--')) {
  console.error('Usage: npm run make-admin -- <email> [--revoke]');
  process.exit(1);
}

await mongoose.connect(process.env.MONGODB_URI);
const { matchedCount } = await User.updateOne({ email }, { isAdmin: !revoke });
await mongoose.disconnect();
if (!matchedCount) {
  console.error(`No user with email ${email}`);
  process.exit(1);
}
console.log(`${email} is ${revoke ? 'no longer an admin' : 'now an admin'}.`);
