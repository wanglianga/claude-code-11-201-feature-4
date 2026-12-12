import React, {useEffect,useRef,useState} from 'react';
import {createRoot} from 'react-dom/client';
import './transport.css';

type Edition = 'A'|'B';
type Bar = [number,number,number[]];
const lastBeat=96*4-1;
const labels=['连奏','轻收','保持','点奏'];
const asset=import.meta.env.BASE_URL+'scores/';
function Notes({bar}:{bar:Bar}) {
  return <div className="staff" aria-label="音符">{bar[2].map((pitch,index)=><i className="note" data-pitch={pitch} key={index} style={{left:7+8*index,top:44-3*pitch}}/>)}</div>
}
function App(){
  const [editions,setEditions]=useState<Partial<Record<Edition,Bar[]>>>({});
  const [edition,setEdition]=useState<Edition>('A');
  const [beat,setBeat]=useState(0);
  const [period,setPeriod]=useState(240);
  const [running,setRunning]=useState(false);
  const [target,setTarget]=useState(16);
  const [error,setError]=useState('');
  useEffect(()=>{
    Promise.all(['A','B'].map(async v=>[v,await fetch(asset+v+'-frozen.json').then(r=>r.json())]))
      .then(data=>setEditions(Object.fromEntries(data))).catch(()=>setError('谱源不可用'));
  },[]);
  const transport=useRef({phase:0,at:performance.now(),period:240,running:false});
  function phase(now:number){const t=transport.current;return Math.min(lastBeat,t.phase+(t.running?(now-t.at)/t.period:0))}
  function settle(now=performance.now()){
    const t=transport.current;
    t.phase=phase(now);t.at=now;
    setBeat(Math.floor(t.phase));
    if(t.phase>=lastBeat){t.running=false;setRunning(false)}
  }
  function toggle(){
    settle();
    transport.current.running=!transport.current.running;
    setRunning(transport.current.running);
  }
  function changePeriod(value:number){
    settle();transport.current.period=value;setPeriod(value);
  }
  function seek(){
    settle();transport.current.phase=(target-1)*4;transport.current.at=performance.now();setBeat(transport.current.phase);
    bump(value=>value+1);
  }
  const [revision,bump]=useState(0);
  useEffect(()=>{
    if(!running)return;
    let handle=0;
    const tick=()=>{
      const value=phase(performance.now());
      setBeat(Math.floor(value));
      if(value>=lastBeat){settle();return}
      schedule(value);
    }
    function schedule(value:number){
      handle=window.setTimeout(tick,Math.max(1,(Math.floor(value)+1-value)*transport.current.period));
    }
    tick();
    return ()=>clearTimeout(handle);
  },[running,period,revision]);
  const current=1+Math.floor(beat/4);
  useEffect(()=>{if(beat>=lastBeat)setRunning(false)},[beat]);
  const group=Math.floor((current-1)/16);
  const rows=(editions[edition]||[]).slice(group*16,group*16+16);
  return <main data-ready={rows.length ? edition : ''}>
    <h1>乐团排练谱台</h1>
    <nav>
      <button id="transport" disabled={!rows.length} onClick={toggle}>{running?'暂停':'开始'}</button>
      <label>每拍 <select id="period" value={period} onChange={e=>changePeriod(+e.target.value)}><option value="240">240 毫秒</option><option value="400">400 毫秒</option><option value="160">160 毫秒</option></select></label>
      <label>起始小节 <select id="target" value={target} onChange={e=>setTarget(+e.target.value)}>{[1,16,17,70,96].map(n=><option key={n}>{n}</option>)}</select></label>
      <button id="seek" onClick={seek}>定位</button>
      <label>谱版 <select id="edition" value={edition} onChange={e=>setEdition(e.target.value as Edition)}><option>A</option><option>B</option></select></label>
    </nav>
    <output id="status" data-beat={beat} data-playing={running} aria-live="polite">第 {current} 小节 / 第 {beat%4+1} 拍 {running?'演奏中':'已暂停'}</output>
    {error && <p>{error}</p>}
    <div id="score">
      {rows.map(bar=><article key={bar[0]} data-bar={bar[0]} className={bar[0]===current?'active':''}><b>{bar[0]} / {labels[bar[1]]}</b><Notes bar={bar}/></article>)}
    </div>
  </main>;
}
createRoot(document.getElementById('root')!).render(<App/>);
