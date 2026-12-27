import { Database } from 'bun:sqlite';
import { table, t } from '/Users/jeffersonchukwuka/.t3/worktrees/syncmesh-v2/t3code-8d5681ce/packages/schema/src/index.ts';
import { compileRead } from '/Users/jeffersonchukwuka/.t3/worktrees/syncmesh-v2/t3code-8d5681ce/packages/storage/src/read-filter.ts';
import { evaluate, ne, not, rowIs, isIn, NO_ROLES } from '/Users/jeffersonchukwuka/.t3/worktrees/syncmesh-v2/t3code-8d5681ce/packages/policy/src/index.ts';
import { createOverlay } from '/Users/jeffersonchukwuka/.t3/worktrees/syncmesh-v2/t3code-8d5681ce/packages/engine/src/overlay.ts';
const tab = table('items', {id:t.text().primaryKey(), value:t.text().nullable()});
const db=new Database(':memory:'); db.exec("CREATE TABLE items (id TEXT PRIMARY KEY, value TEXT); INSERT INTO items VALUES ('nil',NULL),('yes','x')");
const principal={account:'a',claims:{}};
for (const [name,node] of [['ne null',ne('value',null)],['not equality',not(rowIs({value:'x'}))],['membership null',isIn('value',[null])]] as const) {
 const c=compileRead(tab,NO_ROLES,{read:node},principal);
 const js=['nil','yes'].filter(id=>evaluate(node,{grant:principal,roles:NO_ROLES,row:new Map([['value',id==='nil'?null:'x']])}));
 const sql=db.query(`SELECT id FROM items WHERE ${c.sql} ORDER BY id`).all(...c.params).map((x:any)=>x.id);
 console.log(JSON.stringify({name,js,sql,predicate:c.sql}));
}
const overlay=createOverlay({row:()=>new Map([['owner','old'],['body','old']]),partition:()=>undefined});
overlay.wrote({kind:'delete',table:'items',key:'1'} as any,undefined);
console.log('after delete',overlay.row('items' as any,'1' as any));
overlay.wrote({kind:'update',table:'items',key:'1',patch:new Map([['body','new']])} as any,undefined);
console.log('after update',Object.fromEntries(overlay.row('items' as any,'1' as any)??[]));
