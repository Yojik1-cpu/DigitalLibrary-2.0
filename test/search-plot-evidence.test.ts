import assert from "node:assert/strict";
import test from "node:test";
import {migrate} from "../db/migrate.js";
import {createTestDatabase} from "./database.js";
import {selectNearestBooks,orderPlotFront} from "../src/search/search-index.js";
import {lexicalSet} from "../src/search/catalog.js";
test("plot ranking rewards distinct sections, not repeated windows; keeps convincing metadata, short books, and name lookups", {
  skip: !process.env.TEST_DATABASE_URL && "requires separate test DB",
}, async t=>{
  const {pool,close}=await createTestDatabase();t.after(close);await migrate(pool);
  const p={id:"p",dimensions:2,maxDistance:.25,candidates:32,catalog:{instruction:"test",singleDistance:.45,maxDistance:.505,minChars:60}};
  await pool.query("insert into books(title) values ('Incidental'),('Corroborated'),('Short story'),('Synopsis only'),('Out of scope')");
  const v=(d:number)=>JSON.stringify([1-d,Math.sqrt(1-(1-d)**2)]);
  async function add(id:number,ds:number[],repeat=false,profile="p"){
    await pool.query("insert into book_search_index(book_id,kind,status,profile,dimensions) values($1,'text','ready',$2,2)",[id,profile]);
    for(let i=0;i<ds.length;i++){
      const fragment="a".repeat(ds.length>1?24000:900);const {rows:[s]}=await pool.query("insert into sections(book_id,ordinal,plain_text,safe_html) values($1,$2,$3,'') returning id",[id,i+1,fragment]);
      // Mark the far edge of each 12k block so that the scored text volume really is novel-sized.
      if(ds.length>1)for(const start of [11900,12000,23900])await pool.query("insert into search_fragments(book_id,section_id,start_offset,end_offset,excerpt,embedding,fingerprint,profile,dimensions) values($1,$2,$3,$4,repeat('a',100),$5::vector,'test',$6,2)",[id,s.id,start,start+100,v(repeat&&i===0&&start>=12000?.75:ds[i]),profile]);
      for(let j=0;j<(repeat&&i===0?8:1);j++)await pool.query("insert into search_fragments(book_id,section_id,start_offset,end_offset,excerpt,embedding,fingerprint,profile,dimensions) values($1,$2,$3,$4,$5,$6::vector,'test',$7,2)",[id,s.id,j*100,j*100+100,"a".repeat(100),v(ds[i]),profile]);
    }
    await pool.query("update book_search_index set status='ready' where book_id=$1 and kind='text'",[id]);
  }
  await add(1,[.05,.75,.75,.75,.75],true);await add(2,[.13,.14,.15,.16,.17]);await add(3,[.1]);await add(5,[0],false, "different-profile");
  await pool.query("insert into book_search_index(book_id,kind,status,profile,dimensions,embedding,fingerprint) values(4,'metadata','ready','p',2,$1::vector,'test')",[v(.08)]);
  const fetch=(q:string,limit=32)=>lexicalSet(pool,q).then(f=>selectNearestBooks(pool,[1,0],p,limit,q,f));
  const scene=await fetch("some long narrative clue");
  assert.deepEqual(scene.map(x=>x.id),["4","3","2","1"]);
  assert.ok(scene[2].distance<scene[3].distance);assert.ok(scene[2].passage);assert.ok(!scene[0].passage);
  assert.deepEqual((await fetch("name")).map(x=>x.id),["1","4","3","2"]);
  assert.deepEqual((await fetch("some long narrative clue",2)).map(x=>x.id),["4","3"]);
  const no=await selectNearestBooks(pool,[1,0],{...p,id:"unrelated"},32,"a longer clue");assert.deepEqual(no,[]);
  const extra=await pool.query("insert into books(title) values ('One giant unstructured chapter') returning id");
  const long=extra.rows[0].id;
  const sec=await pool.query("insert into sections(book_id,ordinal,plain_text,safe_html) values($1,1,repeat('a',120000),'') returning id",[long]);
  await pool.query("insert into book_search_index(book_id,kind,status,profile,dimensions) values($1,'text','ready','p',2)",[long]);
  for(let k=0;k<10;k++) for(const offset of [0,11900])await pool.query("insert into search_fragments(book_id,section_id,start_offset,end_offset,excerpt,embedding,fingerprint,profile,dimensions) values($1,$2,$3,$4,repeat('a',100),$5::vector,'test','p',2)",[long,sec.rows[0].id,k*12000+offset,k*12000+offset+100,v(k===0?.05:.75)]);
  const unstructured=await fetch("some long narrative clue");
  assert.ok(Math.abs(unstructured.find(x=>x.id===long)!.distance-unstructured.find(x=>x.id==="1")!.distance)<1e-5);
  assert.ok(Math.abs(unstructured.find(x=>x.id==="3")!.distance-.1)<1e-5);
  // A single highly similar excerpt that straddles the boundary remains addressable, but
  // is never counted as independent support on either side of that boundary.
  await pool.query("insert into search_fragments(book_id,section_id,start_offset,end_offset,excerpt,embedding,fingerprint,profile,dimensions) values($1,$2,11950,12050,repeat('a',100),$3::vector,'test','p',2)",[long,sec.rows[0].id,v(.01)]);
  const crossing=(await fetch("some long narrative clue")).find(x=>x.id===long)!;
  assert.ok(crossing.distance>.35 && crossing.distance<.38);assert.equal(crossing.passage?.position.offset,11950);
  // A complete short story with one decisive scene retains its original nearest match.
  await pool.query("delete from search_fragments where book_id=$1 and start_offset>=48000",[long]);
  const shortAgain=(await fetch("some long narrative clue")).find(x=>x.id===long)!;
  assert.ok(Math.abs(shortAgain.distance-.01)<1e-5);
});
test("corroboration reorders the weak front only; protected strong hits, top-ten membership, and later pages are invariant",()=>{
  const a=Array.from({length:14},(_,id)=>({id,established:id===0,corroborated:20-id}));
  const r=orderPlotFront(a);
  assert.deepEqual(r.map(x=>x.id),[0,9,8,1,2,3,4,5,6,7,10,11,12,13]);
  assert.deepEqual(new Set(r.slice(0,10)),new Set(a.slice(0,10)));
  assert.deepEqual(orderPlotFront(a.map(x=>({...x,established:x.id<3}))).map(x=>x.id),a.map(x=>x.id));
});