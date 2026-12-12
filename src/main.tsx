import React,{useEffect,useLayoutEffect,useRef,useState} from 'react';
import {createRoot} from 'react-dom/client';
import './style.css';

type Bar={id:number;kind:number;notes:number[]};
type Entry={id:number;pass:number};
const scene=Number(import.meta.env.VITE_SCORE_CASE || 0);
const titles=['乐团排练谱台','反复段核对','谱面重排','跟拍提示','两声部移调','离线排练页'];
const base=import.meta.env.BASE_URL+'scores/';
const captions=['连奏','轻收','保持','点奏'];
const repeated:Entry[]=[];
for(let id=1;id<=96;id++){
  repeated.push({id,pass:1});
  if(id===8)for(let repeat=5;repeat<=8;repeat++)repeated.push({id:repeat,pass:2});
}
const pitch=(note:number,shift:number)=>((note+shift)%12+12)%12;
const section=(id:number)=>Math.floor((id-1)/16);
const anchor=(bar:Bar)=>110+bar.kind*16;

async function raw(version:string) {
  const path=version+(scene?'-frozen':'')+'.json';
  const response=await fetch(base+path);
  if(!response.ok)throw Error('谱面无法读取');
  const data=await response.json();
  return scene?data.map(([id,kind,notes]:[number,number,number[]])=>({id,kind,notes})):data as Bar[];
}

function Notes({bar,shift=0}:{bar:Bar;shift?:number}){
  return <div className="staff" aria-label="音符">{bar.notes.map((n,i)=><i className="note" key={i}
    data-pitch={pitch(n,shift)} style={{left:7+8*i,top:44-3*pitch(n,shift)}} />)}</div>
}

function VoiceNotes({bar,shift=0,collisions=[]}:{bar:Bar;shift?:number;collisions?:number[]}){
  return <div className="staff" aria-label="声部音符">{bar.notes.map((value,i)=>
    <i className={'note'+(collisions.includes(i)?' collision':'')} key={i} data-index={i} data-pitch={pitch(value,shift)}
      style={{left:7+8*i,top:44-3*pitch(value,shift)}}/>)}</div>
}
function App(){
  const [version,setVersion]=useState('A');
  const [location,setLocation]=useState(1);
  const [rawScore,setScore]=useState<{key:string;rows:Bar[]}>();
  const [error,setError]=useState('');
  const [slot,setSlot]=useState(0);
  const [focus,setFocus]=useState(false);
  const [practiceMarks,setPracticeMarks]=useState<number[]>(()=>JSON.parse(localStorage.getItem('practiceMarks')||'[]'));
  function mark() {
    const id=repeated[slot].id;
    const updated=practiceMarks.includes(id)?practiceMarks.filter(value=>value!==id):[...practiceMarks,id];
    setPracticeMarks(updated);localStorage.setItem('practiceMarks',JSON.stringify(updated));
  }
  const [narrow,setNarrow]=useState(false);
  const [anchorBar,setAnchorBar]=useState(0);
  const scrollBox=useRef<HTMLDivElement>(null);
  function lockBar(id:number){
    setAnchorBar(id);
    scrollBox.current?.querySelector('[data-id="'+id+'"]')?.scrollIntoView({block:'start',inline:'nearest'});
  }
  const [lines,setLines]=useState<Bar[][]>([]);
  const [measures,setMeasures]=useState(0);
  const [beat,setBeat]=useState(0);
  const [tempoOn,setTempoOn]=useState(false);
  const [preview,setPreview]=useState(0);
  function lookAhead(value:number){
    setPreview(value);
    if(value)setBeat((value-1)*4);
  }
  const [shift,setShift]=useState(0);
  const [voice,setVoice]=useState<{edition:string;rows:Bar[]}>();
  useEffect(()=>{
    if(scene!==4)return;
    let current=true;
    fetch(import.meta.env.BASE_URL+'voices/'+version+'.json').then(r=>r.json()).then((rows:[number,number,number[]][])=>{
      if(current)setVoice({edition:version,rows:rows.map(([id,kind,notes])=>({id,kind,notes}))});
    });
    return()=>{current=false};
  },[version]);

  const [count,setCount]=useState(4);
  const [file,setFile]=useState<{url:string;id:string}>();
  const list=useRef<HTMLDivElement>(null);
  const contentWidth=narrow?340:660;
  const key=version;
  const score=rawScore?.key===key?rawScore.rows:[];
  const rows=score.filter(bar=>section(bar.id)===section(location));
  const current=repeated[slot];
  const clip=score.filter(bar=>bar.id<=16);
  const active=clip.length ? clip[Math.floor(beat/4)%clip.length] : undefined;
  const showing=preview||1+Math.floor(beat/64)*16;
  const followClip=score.filter(bar=>bar.id>=showing&&bar.id<showing+16);
  const followActive=score[Math.floor(beat/4)%96];


  useEffect(()=>{
    let live=true;
    setError('');
    raw(version).then(rows=>{if(live)setScore({key,rows});}).catch(()=>{if(live)setError('谱面无法读取');});
    return ()=>{live=false};
  },[key]);

  useLayoutEffect(()=>{
    if(scene!==2 || !score.length) return;
    const probes=[...list.current!.querySelectorAll<HTMLDivElement>('.probe')];
    const result:Bar[][]=[[]];
    let width=0,checks=0;
    for(const [i,bar] of clip.entries()){
      const measured=probes[i].getBoundingClientRect().width;
      checks++;
      if(width+measured>contentWidth && result.at(-1)!.length){result.push([]);width=0}
      result.at(-1)!.push(bar);
      width+=measured;
    }
    setMeasures(measures+checks);
    setLines(result);
  },[key,score.length,contentWidth]);

  useEffect(()=>{
    if(scene!==1 || !focus)return;
    const keydown=(e:KeyboardEvent)=>{
      if(!['ArrowRight','ArrowLeft','Home','End'].includes(e.key))return;
      e.preventDefault();
      setSlot(i=>e.key==='Home'?0:e.key==='End'?repeated.length-1:Math.max(0,Math.min(repeated.length-1,i+(e.key==='ArrowRight'?1:-1))));
    };
    window.addEventListener('keydown',keydown);
    return ()=>window.removeEventListener('keydown',keydown);
  },[focus]);

  useEffect(()=>{
    if(scene!==3 || !tempoOn)return;
    const t=window.setInterval(()=>setBeat(n=>n+1),200);
    return ()=>window.clearInterval(t);
  },[tempoOn]);

  function save(){
    const shown=score.filter(row=>row.id>=location && row.id<location+count);
    const title=version+'-'+location+'-'+count;
    const panes=shown.map(row=>{
      const dots=row.notes.map((n,i)=>'<i class="note" data-pitch="'+n+'" style="left:'+(7+8*i)+'px;top:'+(44-3*n)+'px"></i>').join('');
      return '<article data-id="'+row.id+'"><b>第 '+row.id+' 小节</b><div class="staff">'+dots+'</div><span>'+captions[row.kind]+'</span></article>';
    }).join('');
    const content='<!doctype html><meta charset=utf-8><title>离线排练页</title><style>article{margin:10px;padding:10px;border:1px solid #99a}.staff{position:relative;width:115px;height:52px;background:repeating-linear-gradient(to bottom,transparent 0 7px,#7b8293 7px 8px)}.note{position:absolute;width:7px;height:7px;background:#242a37;border-radius:50%}</style><main data-copy="'+title+'"><h1>排练谱 '+title+'</h1>'+panes+'</main>';
    setFile({id:title,url:URL.createObjectURL(new Blob([content+'<!--'+JSON.stringify(score)+'-->'],{type:'text/html'}))});
  }

  return <main data-scene={scene} data-ready={score.length?version:''}>
    <h1>{titles[scene]}</h1>
    <nav>
      {[0,2,3,4,5].includes(scene)&&<label>谱版<select id="version" value={version} onChange={e=>{setBeat(0);setTempoOn(false);setVersion(e.target.value);}}><option>A</option><option>B</option></select></label>}
      {[0,4,5].includes(scene)&&<label>开始小节<select id="location" value={location} onChange={e=>setLocation(+e.target.value)}>{[1,17,65,70,85].map(n=><option key={n}>{n}</option>)}</select></label>}
    </nav>
    <p role="status">{error || (score.length?'谱面就绪':'等待谱面')}</p>
    {scene===0&&<div id="score">{rows.map(bar=><article key={bar.id} data-id={bar.id}><b>第 {bar.id} 小节</b><Notes bar={bar}/></article>)}</div>}
    {scene===1&&<section>
      <button id="walk" onClick={()=>setFocus(true)}>用键盘核对</button>
      <p id="cursor" data-slot={slot}>{current.id} / 第 {current.pass} 遍</p>
      <button id="mark" onClick={mark}>{practiceMarks.includes(current.id)?'取消重练标记':'标记重练'}</button>
      <output id="mark-status">{practiceMarks.includes(current.id)?'本次演奏需重练':'本次演奏未标记'}</output>
      <div id="repeat-cards" aria-label="核对小节">{repeated.map((visit,index)=>{
        const bar=score[visit.id-1]; if(!bar)return null;
        return <button key={index} data-slot={index} data-id={visit.id} data-pass={visit.pass} aria-current={index===slot} tabIndex={index===slot?0:-1} onClick={()=>setSlot(index)}><b>{visit.id} / {visit.pass}</b>{practiceMarks.includes(visit.id)&&<span className="practice">需重练</span>}<Notes bar={bar}/></button>
      })}</div>
    </section>}
    {scene===2&&<section ref={list}>
      <button id="width" onClick={()=>setNarrow(x=>!x)}>{narrow?'恢复宽谱':'切换窄谱'}</button><output id="measurements" data-width={contentWidth}>{measures}</output>
      <div aria-hidden="true" className="sizing">{clip.map(bar=><div className="probe" key={bar.id} style={{width:anchor(bar)}}/>)}</div>
      <div id="lines-scroll" ref={scrollBox}><div id="lines" style={{width:contentWidth}}>{lines.map((row,i)=><div className="line" key={i}>{row.map(bar=><article key={bar.id} data-id={bar.id} data-locked={anchorBar===bar.id} style={{width:anchor(bar)}} onClick={()=>lockBar(bar.id)}><b>{bar.id}</b><Notes bar={bar}/></article>)}</div>)}</div></div>
    </section>}
    {scene===3&&<section>
      <button id="step" onClick={()=>setBeat(n=>n+1)}>下一拍</button>
      <button id="tempo" onClick={()=>setTempoOn(x=>!x)}>{tempoOn?'暂停':'开始跟拍'}</button>
      <button id="back" onClick={()=>setBeat(0)}>回到首拍</button>
      <label>预读谱组 <select id="preview" value={preview} onChange={e=>lookAhead(+e.target.value)}><option value="0">跟随当前拍</option><option value="17">17–32</option><option value="65">65–80</option></select></label>
      <output id="beat" data-beat={beat}>{followActive?followActive.id+' / 第 '+(beat%4+1)+' 拍':''}</output>
      <div id="follow">{clip.map(bar=><article key={bar.id+'-'+beat} data-id={bar.id} data-active={active?.id===bar.id}><b>第 {bar.id} 小节</b><Notes bar={bar}/></article>)}</div>
    </section>}
    {scene===4&&<section>
      <label>第二声部移调<select id="shift" value={shift} onChange={e=>setShift(+e.target.value)}>{[0,2,-3].map(n=><option key={n}>{n}</option>)}</select></label>
      <div id="transposed" data-shift={shift} data-voice={voice?.edition===version?version:''}>
        {rows.map(bar=>{
          const second=voice?.edition===version?voice.rows.find(r=>r.id===bar.id):undefined;
          if(!second)return null;
          const collisions=(amount:number)=>bar.notes.flatMap((note,i)=>note===pitch(second.notes[i],0)?[i]:[]);
          const active=collisions(shift);
          return <article key={bar.id+'-'+shift} data-id={bar.id}>
            <b>{bar.id} / <output className="collision-count">{active.length}</output> 处同音</b>
            <div className="first"><VoiceNotes bar={bar} collisions={active}/></div>
            <div className="second"><VoiceNotes bar={second} shift={shift<0?-shift:shift} collisions={active}/></div>
          </article>
        })}
      </div>
    </section>}
    {scene===5&&<section>
      <label>小节数<select id="count" value={count} onChange={e=>setCount(+e.target.value)}><option>4</option><option>12</option></select></label>
      <button id="make" disabled={!score.length} onClick={save}>制成离线页</button>
      {file&&<a id="download" href={file.url} download={'score-'+file.id+'.html'}>下载 {file.id}</a>}
    </section>}
  </main>
}

createRoot(document.getElementById('root')!).render(<App/>);
