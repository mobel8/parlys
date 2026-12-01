'use strict';
const fs = require('fs'), path = require('path'), assert = require('assert/strict');
const { transcribeWithGroq } = require('../dist/main/engines/whisper');
const { splitLongWav } = require('../dist/main/services/wav-chunks');
const { analyzeSpeech, trimToSpeech, speechMetaFor } = require('../dist/shared/speech-gate');
const { clauses, numbers } = require('./transcription-fixtures.json');
function tokens(text) {
 return (text.toLowerCase().replace(/\b(\d+)h\b/g,'$1 heures').replace(/\b(\d+)\b/g, (_, n) => numbers[Number(n)-1] || n)
  .replace(/œ/g,'oe').normalize('NFD').replace(/\p{M}/gu,'').match(/[\p{L}\p{N}]+/gu) || []);
}
function wordErrorRate(expected, actual) {
 const a=tokens(expected), b=tokens(actual); let row=Array.from({length:b.length+1},(_,i)=>i);
 for(let i=1;i<=a.length;i++){const next=[i];for(let j=1;j<=b.length;j++)next[j]=Math.min(next[j-1]+1,row[j]+1,row[j-1]+Number(a[i-1]!==b[j-1]));row=next;}
 return row[b.length]/a.length;
}
async function main() {
 const date=process.argv.find(arg=>arg.startsWith('--date='))?.slice(7)||new Date().toISOString().slice(0,10);
 if(!/^\d{4}-\d{2}-\d{2}$/.test(date))throw Error('Expected --date=YYYY-MM-DD');
 const out=path.join(__dirname,'../_audit-transcription');
 const file=path.join(out,'long-dictation-'+date+'.json');
 if(process.argv.includes('--verify-saved')){
  const reports=JSON.parse(fs.readFileSync(file,'utf8'));
  for(const report of reports){Object.assign(report,verifyClauses(report.text,report.expectedPhrases));console.log(JSON.stringify({...report,text:undefined}));assert.deepEqual(report.missingClauses,[]);}
  return;
 }
 if (!process.argv.includes('--live')) throw Error('Requires --live (synthetic fixtures only)');
 const settings = JSON.parse(fs.readFileSync(path.join(process.env.APPDATA,'parlys/parlys-settings.json'),'utf8')).settings;
 const source=fs.readFileSync(path.join(__dirname,'../_audit-mic/long155.wav'));
 let data,rate; for(let i=12;i+8<=source.length;){const n=source.readUInt32LE(i+4);const id=source.toString('ascii',i,i+4);if(id==='fmt ')rate=source.readUInt32LE(i+12);if(id==='data')data=source.subarray(i+8,i+8+n);i+=8+n+n%2;}
 assert.equal(rate,48000);
 const count=Math.floor(data.length/6), base=Buffer.alloc(count*2);
 for(let i=0;i<count;i++)base.writeInt16LE(Math.round((data.readInt16LE(i*6)+data.readInt16LE(i*6+2)+data.readInt16LE(i*6+4))/3),i*2);
 const reports=[];
 for(const [label,repeats,noisy] of [['continuous-background',1,true],['beyond-old-cutoff',5,false]]){
  const requested=process.argv.find(a=>a.startsWith('--case='))?.slice(7);if(requested&&requested!==label)continue;
  let pcm=Buffer.concat(Array.from({length:repeats},()=>base));
  if(noisy)for(let i=0;i<pcm.length/2;i++)pcm.writeInt16LE(Math.max(-32768,Math.min(32767,pcm.readInt16LE(i*2)+Math.round(250*Math.sin(i*2*Math.PI*97/16000)))),i*2);
  const captureSeconds=pcm.length/32000;
  const samples=new Int16Array(pcm.length/2);for(let i=0;i<samples.length;i++)samples[i]=pcm.readInt16LE(i*2);
  const analysis=analyzeSpeech(samples,16000);assert.ok(analysis.hasSpeech);
  const trimmed=trimToSpeech(samples,analysis);pcm=Buffer.alloc(trimmed.length*2);for(let i=0;i<trimmed.length;i++)pcm.writeInt16LE(trimmed[i],i*2);
  const h=Buffer.alloc(44);h.write('RIFF');h.writeUInt32LE(36+pcm.length,4);h.write('WAVEfmt ',8);h.writeUInt32LE(16,16);h.writeUInt16LE(1,20);h.writeUInt16LE(1,22);h.writeUInt32LE(16000,24);h.writeUInt32LE(32000,28);h.writeUInt16LE(2,32);h.writeUInt16LE(16,34);h.write('data',36);h.writeUInt32LE(pcm.length,40);
  const wav=Buffer.concat([h,pcm]), chunks=splitLongWav(wav), started=Date.now();
  const result=await transcribeWithGroq(wav,'audio/wav',{...settings,language:'fr'},AbortSignal.timeout(300000),{speechMeta:speechMetaFor(analysis,16000)});
  const markers=(result.text.match(/phrase\s+(?:num[eé]ro|num|\d)/gi)||[]).length;
  const verification=verifyClauses(result.text,26*repeats);
  const expected=Array.from({length:repeats},()=>clauses.slice(0,26).map((clause,i)=>'Phrase numéro '+numbers[i]+' : '+clause+'.').join(' ')).join(' ');
  const report={label,captureSeconds,audioSeconds:pcm.length/32000,chunks:chunks.length,forcedChunks:chunks.filter(c=>c.ownership).length,elapsedMs:Date.now()-started,expectedPhrases:26*repeats,actualMarkers:markers,...verification,wordErrorRate:wordErrorRate(expected,result.text),text:result.text};
  reports.push(report); console.log(JSON.stringify({...report,text:undefined}));
  fs.writeFileSync(file,JSON.stringify(reports,null,2));
  fs.writeFileSync(path.join(out,'long-dictation-'+date+'-'+label+'.json'),JSON.stringify(report,null,2));
  assert.deepEqual(verification.missingClauses,[],'Every complete clause must survive in the right order');
  assert.ok(result.text.includes('vingt-six')||result.text.includes('26'),'Last phrase must survive');
 }
}
function verifyClauses(text,count){
 const parts=text.split(/\bphrase\s+/i).slice(1), missingClauses=[], wordingVariants=[];
 if(parts.length!==count)return{verifiedClauses:0,missingClauses:[{error:'Expected '+count+' phrases, got '+parts.length}],wordingVariants};
 for(let i=0;i<count;i++){
  const body=parts[i].replace(/^(?:num[eé]ro\s+)?\d+\s*[,.:]?\s*/i,'');
  const expected=clauses[i%26], rate=wordErrorRate(expected,body);
  // Keep ordinary recognition errors visible; a single inflection or
  // spelling error is distinct from omitting a clause or its ending.
  const edits=Math.round(rate*tokens(expected).length);
  if(edits>1)missingClauses.push({index:i+1,expected,actual:body,edits});
  if(edits)wordingVariants.push({index:i+1,expected,actual:body,edits});
 }
 return{verifiedClauses:count-missingClauses.length,missingClauses,wordingVariants};
}
main().catch(e=>{console.error(e);process.exitCode=1});
