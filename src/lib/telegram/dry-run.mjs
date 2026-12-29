import { maskToken } from '../../lib.mjs';
import { lino } from '../config/lino.mjs';

export function printDryRun({ token, allowedChats, allowedTopics, commands, solveOverrides, hiveOverrides }) {
  console.log('\n✅ Dry-run mode: All validations passed successfully!');
  console.log('\nConfiguration summary:');
  console.log('  Token:', token ? maskToken(token) : 'not set');
  if (allowedChats && allowedChats.length > 0) {
    console.log('  Allowed chats:', lino.format(allowedChats));
  } else {
    console.log('  Allowed chats: All (no restrictions)');
  }
  if (allowedTopics && allowedTopics.length > 0) {
    console.log('  Allowed topics:', lino.formatLinks(allowedTopics));
  }
  console.log('  Commands enabled:', commands);
  if (solveOverrides.length > 0) {
    console.log('  Solve overrides:', lino.format(solveOverrides));
  }
  if (hiveOverrides.length > 0) {
    console.log('  Hive overrides:', lino.format(hiveOverrides));
  }
  console.log('\n🎉 Bot configuration is valid. Exiting without starting the bot.');
}
