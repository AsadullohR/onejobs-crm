import { useState, useRef, useEffect } from "react";
import { useT } from "./theme.js";
import { STAGES, DONE, LOST } from "./constants.js";
import { uid, fmtM, fmtMs, fmtD, isOD, inp, lab, I, Pill, Av, Modal, SearchSelect, gS } from "./helpers.jsx";
import { candidatesAPI, leadDocsAPI, leadsAPI } from "./api.js";
import { MINISTRY_FIELDS, toIsoDate, normalizeMinistryCv, validateMinistryCv } from "./ministryCv.mjs";

// ─── LEAD DRAWER ──────────────────────────────────────────────────────────────
function Drawer({lead, user, team, leads, tasks, onSave, onClose, onAddTask, config, roles, addNotif, vacancies=[]}) {
const T=useT();
const isNew=!lead.id||String(lead.id).startsWith("tmp-");
const [form,setForm]=useState({
  cv:{},
  history:[],
  q1:false,
  q2:false,
  q3:false,
  xba:false,
  kpiSales:false,
  kpiConsult:false,
  kpiDocs:false,
  q1R:null,
  q2R:null,
  q3R:null,
  xbaR:null,
  sofFoyda:null,

  ...lead,

  docs: {
    ownerSales: null,
    ownerConsult: null,
    ownerDocs: null,
    ...(lead.docs || {})
  },
});
  const [tab,setTab]=useState("info");
  const [saving,setSaving]=useState(false);
  // The drawer opens at once from list data (no notes/CV) and swaps in the full
  // record a moment later. Saving in between would send a notes list that is
  // missing everything already stored, so hold the button until it arrives.
  const loadingFull=lead._listOnly===true;
  const [note,setNote]=useState("");
  const [tTitle,setTTitle]=useState(""); const [tDue,setTDue]=useState(""); const [tAsgn,setTAsgn]=useState(user.id);
  const [showCV,setShowCV]=useState(false);
  const photoRef=useRef();
  const f=(k,v)=>setForm(p=>({...p,[k]:v}));
  const cv=(k,v)=>setForm(p=>({...p,cv:{...(p.cv||{}),[k]:v}}));
  const d=(k,v)=>setForm(p=>({...p,docs:{...(p.docs||{}),[k]:v}}));
  const perm=roles[user.role]||{};
  const canOwner=perm.canOwner;
  const canEdit=perm.canEdit;
  const isPartner=user.role==="partner";
  const s=gS(form.status);
  const isDone=DONE.includes(form.status);
  const leadTasks=tasks.filter(t=>t.leadId===lead.id);
  const addNote=()=>{if(!note.trim())return;f("history",[...(form.history||[]),{text:note,by:user.id,at:new Date().toISOString()}]);setNote("");};
  // New (unsaved) leads have no real ID yet — queue tasks locally and create
  // them right after the lead is saved and gets its NO-xxx id.
  const [pendingTasks,setPendingTasks]=useState([]);
  const addTask=()=>{
    if(!tTitle.trim())return;
    const t={id:uid(),title:tTitle,assignee:Number(tAsgn),leadId:form.id,priority:"medium",status:"todo",due:tDue,createdBy:user.id,at:new Date().toISOString(),desc:""};
    if(isNew){setPendingTasks(p=>[...p,t]);}
    else{onAddTask(t);}
    setTTitle("");setTDue("");
  };
  const teamOpts=team.filter(t=>t.active!==false&&!["partner","employer"].includes(t.role)).map(t=>({value:t.id,label:t.name,id:t.id,phone:t.phone}));

  const [vacCands, setVacCands] = useState([]);
  useEffect(() => {
    if (!lead.id) return;
    candidatesAPI.getByLead(lead.id).then(setVacCands).catch(() => {});
  }, [lead.id]);

  // When full lead data arrives (after initial list-data open), patch history/cv into form
  useEffect(() => {
    if (lead._listOnly === false) {
      setForm(p => ({
        ...p,
        history: lead.history?.length ? lead.history : p.history,
        cv: Object.keys(lead.cv || {}).length ? lead.cv : p.cv,
        dest: lead.dest || p.dest,
      }));
    }
  }, [lead._listOnly]);

  // Document checklist — from config (customizable by admin), fallback to defaults
  const DEFAULT_DOC_TYPES = [
    { key:"passport",   label:"📘 Pasport",                  desc:"Pasport nusxasi va asl" },
    { key:"photo",      label:"📸 Rasm",                      desc:"3×4 rasm (6 dona)" },
    { key:"medical",    label:"🏥 Tibbiy Guvohnoma",          desc:"Tibbiy tekshiruv natijasi" },
    { key:"police",     label:"👮 Politsiya Ma'lumotnomasi",  desc:"Sudlanmaganlik haqida" },
    { key:"diploma",    label:"🎓 Diplom/Attestat",           desc:"Ta'lim hujjati" },
    { key:"contract",   label:"📄 Shartnoma",                 desc:"Ish shartnomasi imzolandi" },
    { key:"visa_apply", label:"🛂 Vizaga Topshirildi",        desc:"Elchixonaga topshirilgan sana" },
    { key:"visa_got",   label:"✈️ Viza Olindi",               desc:"Viza qo'lga tegdi" },
    { key:"ticket",     label:"🎫 Aviachipta",                desc:"Aviachiptа band qilindi" },
    { key:"departure",  label:"🛫 Jo'nab Ketdi",              desc:"Jo'nab ketish tasdiqlandi" },
  ];
  const EMPLOYER_CONTRACT_DOC = { key:"employer_contract", label:"📑 Ish beruvchi bilan ish shartnomasi", desc:"Chet eldagi ish beruvchi bilan imzolangan shartnoma (PDF)" };
  const BASE_DOC_TYPES = config?.checklistItems?.length ? config.checklistItems : DEFAULT_DOC_TYPES;
  // Always offered, even when an admin saved a custom checklist without it.
  const DOC_TYPES = BASE_DOC_TYPES.some(d => d.key === "employer_contract") ? BASE_DOC_TYPES : [...BASE_DOC_TYPES, EMPLOYER_CONTRACT_DOC];
  const DOC_STATUSES = {
    pending: { label:"Kutilmoqda", next:"done" },
    done:    { label:"✅ Tayyor",  next:"na" },
    na:      { label:"— N/A",      next:"pending" },
  };
  const [leadDocs, setLeadDocs] = useState({});
  // Status change timeline from status_log
  const [statusHistory, setStatusHistory] = useState([]);
  useEffect(() => {
    if (!lead.id || String(lead.id).startsWith("tmp-")) return;
    leadsAPI.statusLog(lead.id).then(r => setStatusHistory(Array.isArray(r) ? r : [])).catch(() => {});
  }, [lead.id]);
  useEffect(() => {
    if (!lead.id) return;
    leadDocsAPI.getByLead(lead.id)
      .then(docs => {
        const map = {};
        docs.forEach(d => { map[d.docType] = d; });
        setLeadDocs(map);
      })
      .catch(() => {});
  }, [lead.id]);
  const updateDoc = async (docType, status, notes) => {
    if (!lead.id) return;
    try {
      const saved = await leadDocsAPI.upsert(lead.id, docType, { status, notes });
      setLeadDocs(p => ({ ...p, [docType]: saved }));
    } catch (e) { console.error(e); }
  };
  const doneCount = DOC_TYPES.filter(dt => leadDocs[dt.key]?.status === 'done').length;

  const TABS=[
    {k:"info",l:"Ma'lumot"},
    {k:"owners",l:"Mas'ullar"},
    {k:"kpi",l:"KPI"},
    {k:"pay",l:"To'lovlar"},
    {k:"docs",l:"Hujjatlar"},
    {k:"checklist",l:`✅ Tekshiruv(${doneCount}/${DOC_TYPES.length})`},
    {k:"cv",l:"CV"},
    {k:"vacancies",l:`Vakansiyalar(${vacCands.length})`},
    {k:"tasks",l:`Vazifalar(${leadTasks.length})`},
    {k:"notes",l:`Izohlar(${(form.history||[]).length})`},
    {k:"history",l:`📜 Tarix(${statusHistory.length})`},
  ];
  const inpS=inp(T); const labS=lab(T);

  return <div style={{position:"fixed",inset:0,zIndex:300,display:"flex"}}>
    
    <div onClick={onClose} style={{flex:1,background:"rgba(0,0,0,.5)"}}/>
    <div style={{width:530,background:T.bg,borderLeft:`1px solid ${T.border}`,display:"flex",flexDirection:"column",boxShadow:T.shadow}}>
      {/* Header */}
      <div style={{padding:"12px 16px",borderBottom:`1px solid ${T.border}`,background:T.card,flexShrink:0}}>
        <div style={{display:"flex",justifyContent:"space-between",alignItems:"flex-start",marginBottom:7}}>
          <div style={{flex:1,minWidth:0}}>
            <div style={{display:"flex",alignItems:"center",gap:6,marginBottom:2}}>
              <span style={{fontSize:10,color:T.accent,fontWeight:700,letterSpacing:"0.08em"}}>{isNew?"Yangi mijoz":form.id}</span>
              {!isNew&&<button onClick={()=>{const url=`${window.location.origin}${window.location.pathname}?track=${form.id}`;navigator.clipboard.writeText(url).then(()=>{alert("✅ Tracking havola nusxalandi:\n"+url);});}} title="Klientga tracking havolasini yuboring" style={{fontSize:9,padding:"2px 7px",borderRadius:4,background:`${T.accent}18`,color:T.accent,border:`1px solid ${T.accent}44`,cursor:"pointer",fontWeight:600,lineHeight:1.4}}>🔗 Havola</button>}
            </div>
            <div style={{fontSize:16,fontWeight:900,color:T.text,marginBottom:5,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{form.name||"Yangi mijoz"}</div>
            <div style={{display:"flex",gap:5,flexWrap:"wrap",alignItems:"center"}}><Pill sk={form.status}/>{form.country&&<span style={{fontSize:10,color:T.muted}}>🌍 {form.country}</span>}</div>
          </div>
          <button onClick={onClose} style={{background:T.card2,border:`1px solid ${T.border}`,borderRadius:"50%",width:28,height:28,display:"flex",alignItems:"center",justifyContent:"center",cursor:"pointer",color:T.muted,marginLeft:8}}>{I.x}</button>
        </div>
        {!isPartner&&<div>
          <label style={labS}>Holat</label>
          <select value={form.status} onChange={e=>f("status",e.target.value)} style={{...inpS,fontWeight:700,color:s.c}}>
            {(()=>{
              // One-way gate: once a lead has moved past "Qilindi", it can
              // never be set back to "Qilindi".
              const qIdx=STAGES.findIndex(st=>st.key==="Qilindi");
              const origIdx=STAGES.findIndex(st=>st.key===lead.status);
              const pastQilindi=origIdx>qIdx;
              return STAGES.filter(st=>!(pastQilindi&&st.key==="Qilindi")).map(st=><option key={st.key} value={st.key}>{st.label}</option>);
            })()}
          </select>
        </div>}
      </div>
      {/* Tabs */}
      <div style={{display:"flex",borderBottom:`1px solid ${T.border}`,background:T.card,overflowX:"auto",flexShrink:0}}>
        {TABS.filter(t=>!isPartner||["docs","cv","info","history"].includes(t.k)).map(({k,l})=>(
          <button key={k} onClick={()=>setTab(k)} style={{padding:"7px 10px",border:"none",borderBottom:tab===k?`2px solid ${T.accent}`:"2px solid transparent",background:"none",cursor:"pointer",fontSize:10,fontWeight:tab===k?700:400,color:tab===k?T.text:T.muted,whiteSpace:"nowrap"}}>{l}</button>
        ))}
      </div>
      <div style={{padding:"14px 16px",flex:1,overflowY:"auto"}}>
        {/* INFO */}
        {tab==="info"&&<div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:9}}>
          <div style={{gridColumn:"1/-1"}}><label style={labS}>Ism Familiya *</label><input value={form.name||""} onChange={e=>f("name",e.target.value)} disabled={!canEdit&&!isNew} style={inpS}/></div>
          <div><label style={labS}>Telefon</label>
            <div style={{display:"flex",gap:5}}>
              <input value={form.phone||""} onChange={e=>f("phone",e.target.value)} disabled={!canEdit&&!isNew} style={{...inpS,flex:1}}/>
              {form.phone&&<a href={`tel:${form.phone}`} style={{padding:"7px 8px",borderRadius:6,background:`${T.green}22`,color:T.green,border:`1px solid ${T.green}44`,fontSize:11,textDecoration:"none",display:"flex",alignItems:"center",flexShrink:0}}>{I.phone}</a>}
            </div></div>
          <div><label style={labS}>Telegram</label><input value={form.telegram||""} onChange={e=>f("telegram",e.target.value)} disabled={!canEdit&&!isNew} style={inpS}/></div>
          <div><label style={labS}>Jinsi</label><select value={form.gender||""} onChange={e=>f("gender",e.target.value)} disabled={!canEdit&&!isNew} style={inpS}><option value="">–</option><option>Erkak</option><option>Ayol</option></select></div>
          <div><label style={labS}>Mamlakat</label><select value={form.country||""} onChange={e=>f("country",e.target.value)} disabled={!canEdit&&!isNew} style={inpS}><option value="">–</option>{config.countries.map(c=><option key={c}>{c}</option>)}</select></div>
          <div><label style={labS}>Soha</label><select value={form.sector||""} onChange={e=>f("sector",e.target.value)} disabled={!canEdit&&!isNew} style={inpS}><option value="">–</option>{config.sectors.map(s=><option key={s}>{s}</option>)}</select></div>
          <div><label style={labS}>Lavozim</label><select value={form.position||""} onChange={e=>f("position",e.target.value)} disabled={!canEdit&&!isNew} style={inpS}><option value="">–</option>{config.positions.map(p=><option key={p}>{p}</option>)}</select></div>
          <div><label style={labS}>Manba</label><select value={form.source||""} onChange={e=>f("source",e.target.value)} disabled={!canEdit&&!isNew} style={inpS}>
            <option value="">–</option>
            {(()=>{const partnerNames=team.filter(t=>t.role==="partner").map(t=>t.name);return <>
              {form.source&&!config.sources.includes(form.source)&&!partnerNames.includes(form.source)&&<option value={form.source}>{form.source}</option>}
              {partnerNames.length>0&&<optgroup label="🤝 Hamkorlar">{partnerNames.map(n=><option key={n} value={n}>{n}</option>)}</optgroup>}
              <optgroup label="Manbalar">{config.sources.map(s=><option key={s}>{s}</option>)}</optgroup>
            </>;})()}
          </select></div>
          <div><label style={labS}>Lead sifati</label><select value={form.quality||""} onChange={e=>f("quality",e.target.value)} disabled={!canEdit&&!isNew} style={{...inpS,color:form.quality==="Sifatli"?T.green:form.quality==="O'rtacha"?T.yellow:form.quality==="Sifatsiz"?T.red:T.text,fontWeight:form.quality?700:400}}><option value="">– Sifatsiz baholanmagan</option><option value="Sifatli">✅ Sifatli</option><option value="O'rtacha">🟡 O'rtacha</option><option value="Sifatsiz">🔴 Sifatsiz</option></select></div>
          <div style={{gridColumn:"1/-1"}}><label style={labS}>Sifat izohi</label><input value={form.qualityNote||""} onChange={e=>f("qualityNote",e.target.value)} disabled={!canEdit&&!isNew} style={inpS} placeholder="Sifat haqida qisqacha izoh..."/></div>
          <div style={{gridColumn:"1/-1"}}><label style={labS}>Izoh</label><textarea value={form.comment||""} onChange={e=>f("comment",e.target.value)} disabled={!canEdit&&!isNew} rows={2} style={{...inpS,resize:"vertical"}}/></div>
          <div><label style={labS}>Reklama nomi (Meta/Target)</label><input value={form.reklamaName||""} onChange={e=>f("reklamaName",e.target.value)} disabled={!canEdit&&!isNew} style={inpS} placeholder="Reklama kampaniyasi..."/></div>
          {!isPartner&&<div style={{gridColumn:"1/-1",borderTop:`1px solid ${T.border}`,paddingTop:9,marginTop:4}}>
            <div style={{fontSize:9,fontWeight:700,color:T.muted,textTransform:"uppercase",letterSpacing:"0.05em",marginBottom:8}}>🛂 Vazirlik uchun ma'lumotlar</div>
            <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:8}}>
              {MINISTRY_FIELDS.map(({key,label,type})=>(
                <div key={key}><label style={labS}>{label}</label>
                  {type==="date"
                    ?<input type="date" value={toIsoDate((form.cv||{})[key])} onChange={e=>cv(key,e.target.value)} disabled={!canEdit&&!isNew} style={inpS}/>
                    :<input inputMode={type==="numeric"?"numeric":undefined} value={(form.cv||{})[key]||""} onChange={e=>cv(key,key==="passportNo"?e.target.value.replace(/\s+/g,"").toUpperCase():e.target.value)} disabled={!canEdit&&!isNew} style={inpS}/>}
                </div>
              ))}
              <div style={{gridColumn:"1/-1"}}><label style={labS}>Manzil</label><input value={(form.cv||{}).address||""} onChange={e=>cv("address",e.target.value)} disabled={!canEdit&&!isNew} style={inpS}/></div>
              <div><label style={labS}>Ish davlati</label><div style={{...inpS,opacity:0.8}}>{form.country||"–"}</div></div>
            </div>
          </div>}
          <div style={{gridColumn:"1/-1",borderTop:`1px solid ${T.border}`,paddingTop:9,marginTop:4}}>
            <div style={{fontSize:9,fontWeight:700,color:T.muted,textTransform:"uppercase",letterSpacing:"0.05em",marginBottom:8}}>📅 Muhim sanalar</div>
            <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:8}}>
              <div><label style={labS}>📅 Qayd qilingan sana</label><input type="date" value={form.createdAt||""} onChange={e=>f("createdAt",e.target.value)} disabled={!canEdit&&!isNew} style={inpS}/></div>
              <div><label style={labS}>📞 So'ngi aloqa vaqti</label><input type="date" value={form.lastCall||""} onChange={e=>f("lastCall",e.target.value)} disabled={!canEdit&&!isNew} style={inpS}/></div>
              <div><label style={labS}>💻 Onlayn suhbat sanasi</label><input type="date" value={form.onlaynSuhbat||""} onChange={e=>f("onlaynSuhbat",e.target.value)} disabled={!canEdit&&!isNew} style={inpS}/></div>
              <div>
                <label style={labS}>📅 Suhbat belgilangan sana</label>
                <input type="date" value={form.suhbatBelgilangan||""} onChange={e=>f("suhbatBelgilangan",e.target.value)} disabled={!canEdit&&!isNew} style={inpS}/>
                {form.suhbatBelgilangan&&(()=>{
                  // One-click client reminder with prefilled text
                  const msg=`Assalomu alaykum${form.name?", "+form.name:""}! OneJobs'dan eslatma: ${fmtD(form.suhbatBelgilangan)} kuni ofisimizdagi suhbatga taklif qilingansiz. Iltimos, kelishingizni tasdiqlang. Savollaringiz bo'lsa shu yerga yozing. Rahmat! 🤝`;
                  const enc=encodeURIComponent(msg);
                  let digits=(form.phone||"").replace(/\D/g,"");
                  if(digits.length===9)digits="998"+digits;          // local format -> +998
                  else if(digits.length===10&&digits[0]==="0")digits="998"+digits.slice(1);
                  const aS={fontSize:9,fontWeight:700,padding:"3px 8px",borderRadius:5,textDecoration:"none",border:"1px solid",lineHeight:1.6};
                  return <div style={{display:"flex",gap:5,marginTop:5,flexWrap:"wrap"}}>
                    <a href={`https://t.me/share/url?url=%20&text=${enc}`} target="_blank" rel="noopener" style={{...aS,color:"#229ED9",background:"#229ED915",borderColor:"#229ED944"}}>📲 Telegram eslatma</a>
                    {digits.length>=9&&<a href={`https://wa.me/${digits}?text=${enc}`} target="_blank" rel="noopener" style={{...aS,color:"#25D366",background:"#25D36615",borderColor:"#25D36644"}}>💬 WhatsApp</a>}
                    <button onClick={()=>{navigator.clipboard.writeText(msg).then(()=>alert("✅ Xabar nusxalandi — istalgan joyga yuboring"));}} style={{...aS,color:T.muted,background:T.card2,borderColor:T.border,cursor:"pointer"}}>📋 Nusxalash</button>
                  </div>;
                })()}
              </div>
              <div><label style={labS}>🏢 Suhbatga kelgan sana</label><input type="date" value={form.officeSuhbat||""} onChange={e=>f("officeSuhbat",e.target.value)} disabled={!canEdit&&!isNew} style={inpS}/></div>
              <div><label style={labS}>📄 Shartnoma qilgan sana</label><input type="date" value={form.shartnomaSana||""} onChange={e=>f("shartnomaSana",e.target.value)} disabled={!canEdit&&!isNew} style={inpS}/></div>
              <div><label style={labS}>✈️ Viza olingan sana</label><input type="date" value={form.vizaSana||""} onChange={e=>f("vizaSana",e.target.value)} disabled={!canEdit&&!isNew} style={inpS}/></div>
            </div>
          </div>
        </div>}

        {/* OWNERS */}
        {tab==="owners"&&<div>
          <div style={{background:`${T.yellow}15`,border:`1px solid ${T.yellow}33`,borderRadius:8,padding:"9px 12px",marginBottom:14,fontSize:11,color:T.text}}>
            💡 Har bir lead uchun: <b>Mas'ul Sotuvchi</b>, <b>Mas'ul Konsultant</b>, <b>Mas'ul Hujjatchi</b> alohida belgilanadi
          </div>
          {[["ownerSales","💼 Mas'ul Sotuvchi","sales"],["ownerConsult","🎓 Mas'ul Konsultant","docs"],["ownerDocs","📁 Mas'ul Hujjatchi","docs"]].map(([k,label])=>(
            <div key={k} style={{marginBottom:16}}>
              <label style={labS}>{label}</label>
              {/* While the lead is still at "Qilindi", anyone may (re)assign owners */}
              {(canOwner||form.status==="Qilindi")
                ?<SearchSelect items={[{value:null,label:"– Belgilanmagan",id:"",phone:""},...teamOpts]} value={form[k]} onChange={v=>f(k,v)} placeholder="Tanlang"/>
                :<div style={{...inpS,color:T.muted}}>{team.find(t=>t.id===form[k])?.name||"Belgilanmagan"}</div>
              }
              {/* Allow sales to take unassigned */}
              {!form[k]&&roles[user.role]?.canTakeUnassigned&&!canOwner&&(
                <button onClick={()=>f(k,user.id)} style={{marginTop:5,padding:"4px 10px",borderRadius:5,background:`${T.accent}22`,color:T.accent,border:`1px solid ${T.accent}44`,cursor:"pointer",fontSize:10,fontWeight:600}}>Menga olish</button>
              )}
            </div>
          ))}
        </div>}

        {/* KPI */}
        {tab==="kpi"&&<div>
          <div style={{fontSize:11,color:T.muted,marginBottom:14}}>KPI belgilar mas'ul shaxs ishini tasdiqlaydi</div>
          {[["kpiSales","💼 Sotuv KPI","ownerSales","#f97316"],["kpiConsult","🎓 Konsultant KPI","ownerConsult","#22c55e"],["kpiDocs","📁 Hujjatchi KPI","ownerDocs","#06b6d4"]].map(([k,label,ownerKey,c])=>{
            const owner=team.find(t=>t.id===form[ownerKey]);
            return <div key={k} style={{background:form[k]?`${c}15`:T.card2,border:`1px solid ${form[k]?c+"44":T.border}`,borderRadius:9,padding:"12px 14px",marginBottom:10}}>
              <div style={{display:"flex",justifyContent:"space-between",alignItems:"center"}}>
                <label style={{display:"flex",alignItems:"center",gap:8,cursor:canOwner||(user.id===form[ownerKey])?"pointer":"default",fontSize:13,fontWeight:700,color:form[k]?c:T.sub}}>
                  <input type="checkbox" checked={form[k]||false} onChange={e=>f(k,e.target.checked)} disabled={!canOwner&&user.id!==form[ownerKey]} style={{width:16,height:16,accentColor:c}}/>{label}
                </label>
                <div style={{display:"flex",gap:8,alignItems:"center"}}>
                  {owner&&<Av id={owner.id} team={team} size={22}/>}
                  <span style={{fontSize:20}}>{form[k]?"✅":"⬜"}</span>
                </div>
              </div>
              {owner&&<div style={{fontSize:10,color:T.muted,marginTop:4}}>Mas'ul: {owner.name}</div>}
            </div>;
          })}
        </div>}

        {/* PAYMENTS */}
        {tab==="pay"&&!isPartner&&<div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:10}}>
          {[
            ["xba","XBA To'lov","xbaR","#f97316","xbaReceipt","xbaDate","XBA To'lov sana"],
            ["q1","1-Qism","q1R","#ec4899","q1Receipt","q1Date","1-Qism To'lov sana"],
            ["q2","2-Qism","q2R","#8b5cf6","q2Receipt","q2Date","2-Qism To'lov sana"],
            ["q3","3-Qism","q3R","#3b82f6","q3Receipt","q3Date","3-Qism To'lov sana"],
          ].map(([k,lb,rk,c,rcp,dateKey,dateLabel])=>{
            const canChangeDate=!form[dateKey]||["admin","manager"].includes(user.role);
            const rcpData=form[rcp];
            const openRcp=()=>{
              if(!rcpData)return;
              if(rcpData.startsWith("data:")){
                const w=window.open();
                if(rcpData.startsWith("data:application/pdf"))w.document.write(`<iframe src="${rcpData}" style="width:100%;height:100%;border:none"></iframe>`);
                else w.document.write(`<img src="${rcpData}" style="max-width:100%"/>`);
              } else { window.open(rcpData,"_blank"); }
            };
            const downloadRcp=()=>{
              const a=document.createElement("a");
              a.href=rcpData;
              a.download=`${lb}-chek`;
              a.click();
            };
            return (
            <div key={k} style={{background:form[k]?`${c}15`:T.card2,border:`1px solid ${form[k]?c+"44":T.border}`,borderRadius:9,padding:"12px 13px",display:"flex",flexDirection:"column",gap:8}}>
              {/* Checkbox row */}
              <div style={{display:"flex",justifyContent:"space-between",alignItems:"center"}}>
                <label style={{display:"flex",alignItems:"center",gap:8,cursor:"pointer",fontSize:13,fontWeight:700,color:form[k]?c:T.sub}}>
                  <input type="checkbox" checked={form[k]||false} onChange={e=>f(k,e.target.checked)} style={{width:16,height:16,accentColor:c}}/>{lb}
                </label>
                <span style={{fontSize:16}}>{form[k]?"✅":"⬜"}</span>
              </div>
              {/* Date */}
              <div>
                <div style={{fontSize:9,fontWeight:700,color:T.muted,marginBottom:3}}>{dateLabel}</div>
                <input type="date" value={form[dateKey]||""} onChange={e=>f(dateKey,e.target.value)}
                  disabled={!canChangeDate}
                  title={canChangeDate?"":"Faqat menejer/admin o'zgartira oladi"}
                  style={{...inpS,fontSize:10,padding:"3px 7px",width:"100%",
                    opacity:canChangeDate?1:0.55,cursor:canChangeDate?"pointer":"not-allowed",
                    borderColor:form[dateKey]?c:T.border}}/>
              </div>
              {/* Receipt */}
              <div>
                {rcpData?(
                  <div style={{display:"flex",gap:4}}>
                    <button onClick={openRcp} style={{flex:1,fontSize:9,fontWeight:700,padding:"4px 0",borderRadius:5,border:`1px solid ${c}`,background:`${c}15`,color:c,cursor:"pointer"}}>👁 Ko'rish</button>
                    <button onClick={downloadRcp} style={{flex:1,fontSize:9,fontWeight:700,padding:"4px 0",borderRadius:5,border:`1px solid ${T.green}`,background:`${T.green}15`,color:T.green,cursor:"pointer"}}>⬇ Yuklab</button>
                    <button onClick={()=>f(rcp,null)} style={{fontSize:9,padding:"4px 6px",borderRadius:5,border:`1px solid ${T.border}`,background:T.card2,color:T.muted,cursor:"pointer"}}>✕</button>
                  </div>
                ):(
                  <label style={{display:"flex",alignItems:"center",justifyContent:"center",gap:4,fontSize:9,color:T.muted,cursor:"pointer",background:T.card,border:`1px dashed ${T.border}`,borderRadius:5,padding:"5px 0"}}>
                    📎 Chek yuklash
                    <input type="file" accept="image/*,application/pdf" style={{display:"none"}} onChange={e=>{
                      const file=e.target.files[0];if(!file)return;
                      const reader=new FileReader();
                      reader.onload=ev=>f(rcp,ev.target.result);
                      reader.readAsDataURL(file);
                      e.target.value="";
                    }}/>
                  </label>
                )}
              </div>
            </div>
          )})}
        </div>}

        {/* PARTNER DOCS */}
        {tab==="docs"&&(()=>{
          // Two document groups sharing the same storage: what the candidate
          // provides, and what the employer uploads from their portal
          // (same doc_type keys as the employer portal's Documents panel).
          const CLIENT_DOCS=[["contract","📄 Mehnat shartnomasi (bizning xizmat bilan, PDF)"],["passport","Pasport"],["cv_file","CV (fayl)"],["photo","Rasm (3x4)"],["id_card","ID karta"],["diploma","Diplom"],["doc1","Qo'shimcha 1"],["doc2","Qo'shimcha 2"],["doc3","Qo'shimcha 3"],["employer_contract","📑 Ish beruvchi bilan ish shartnomasi (PDF)"]];
          const EMPLOYER_DOCS=[["Mehnat shartnomasi","Mehnat shartnomasi"],["Taklifnoma","Taklifnoma"],["Ish ruxsatnomasi","Ish ruxsatnomasi"],["Med spravka","Med spravka"],["Viza","Viza"],["emp_extra1","Qo'shimcha 1"],["emp_extra2","Qo'shimcha 2"],["emp_extra3","Qo'shimcha 3"]];
          // PDF, images and common office files; stored inline, so keep them modest in size.
          const DOC_ACCEPT=".pdf,.jpg,.jpeg,.png,.gif,.webp,.heic,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.odt,.ods,.txt,.csv,.rtf,.zip,.rar";
          const DOC_MAX_MB=6;
          const pickDocFile=(e,k,docEntry)=>{
            const file=e.target.files[0];e.target.value="";if(!file)return;
            if(file.size>DOC_MAX_MB*1024*1024){alert(`Fayl juda katta (${(file.size/1048576).toFixed(1)} MB). ${DOC_MAX_MB} MB gacha yuklang.`);return;}
            const reader=new FileReader();
            reader.onload=async ev=>{
              try{
                const saved=await leadDocsAPI.upsert(lead.id,k,{status:docEntry.status||"pending",notes:docEntry.notes||null,fileData:ev.target.result,fileName:file.name});
                setLeadDocs(p=>({...p,[k]:{...p[k],...saved,fileData:ev.target.result,fileName:file.name}}));
              }catch(err){alert("Yuklanmadi: "+err.message);}
            };
            reader.readAsDataURL(file);
          };
          const renderDocCard=([k,lb])=>{
              const docEntry = leadDocs[k]||{};
              const hasFile = !!docEntry.fileData;
              const openFile = () => {
                if(!/^data:(image\/|application\/pdf)/.test(docEntry.fileData)){ downloadFile(); return; }
                const w = window.open();
                if(docEntry.fileData.startsWith("data:application/pdf")){
                  w.document.write(`<iframe src="${docEntry.fileData}" style="width:100%;height:100%;border:none"></iframe>`);
                } else {
                  w.document.write(`<img src="${docEntry.fileData}" style="max-width:100%"/>`);
                }
              };
              const downloadFile = () => {
                const a = document.createElement("a");
                a.href = docEntry.fileData;
                a.download = docEntry.fileName || k;
                a.click();
              };
              const uploader=docEntry.updatedBy?team.find(u=>String(u.id)===String(docEntry.updatedBy)):null;
              return (
                <div key={k} style={{background:T.card,border:`1px solid ${hasFile?T.accent+"66":T.border}`,borderRadius:8,padding:"10px 12px"}}>
                  <div style={{fontSize:11,fontWeight:700,color:T.text,marginBottom:2}}>{lb}</div>
                  {uploader&&<div style={{fontSize:8,color:T.muted,marginBottom:4}}>{uploader.role==="employer"?"🏢":"👤"} {uploader.name}{docEntry.updatedAt?` · ${String(docEntry.updatedAt).slice(0,10)}`:""}</div>}
                  {hasFile ? (
                    <div>
                      <div style={{fontSize:9,color:T.muted,marginBottom:6,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{docEntry.fileName||k}</div>
                      <div style={{display:"flex",gap:5}}>
                        <button onClick={openFile} style={{flex:1,padding:"4px 0",fontSize:10,borderRadius:5,border:`1px solid ${T.accent}`,background:`${T.accent}22`,color:T.accent,cursor:"pointer",fontWeight:700}}>👁 Ko'rish</button>
                        <button onClick={downloadFile} style={{flex:1,padding:"4px 0",fontSize:10,borderRadius:5,border:`1px solid ${T.green}`,background:`${T.green}22`,color:T.green,cursor:"pointer",fontWeight:700}}>⬇ Yuklab</button>
                        <label style={{flex:1,padding:"4px 0",fontSize:10,borderRadius:5,border:`1px solid ${T.border}`,background:T.card2,color:T.muted,cursor:"pointer",fontWeight:700,textAlign:"center",display:"block"}}>
                          ✏️
                          <input type="file" accept={DOC_ACCEPT} style={{display:"none"}} onChange={e=>pickDocFile(e,k,docEntry)}/>
                        </label>
                      </div>
                    </div>
                  ) : (
                    <label style={{display:"block",textAlign:"center",padding:"8px 0",fontSize:10,color:T.muted,border:`1px dashed ${T.border}`,borderRadius:6,cursor:"pointer"}}>
                      📎 Fayl yuklash
                      <input type="file" accept={DOC_ACCEPT} style={{display:"none"}} onChange={e=>pickDocFile(e,k,docEntry)}/>
                    </label>
                  )}
                </div>
              );
            };
          return <div>
            <div style={{fontSize:11,color:T.muted,marginBottom:10}}>Hujjatlar yuklash (Hamkor uchun ham mavjud)</div>
            <div style={{fontSize:11,fontWeight:800,color:T.text,marginBottom:8}}>👤 Nomzod hujjatlari</div>
            <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:10,marginBottom:16}}>{CLIENT_DOCS.map(renderDocCard)}</div>
            <div style={{fontSize:11,fontWeight:800,color:T.text,marginBottom:8}}>🏢 Ish beruvchi hujjatlari</div>
            <div style={{fontSize:9,color:T.muted,marginBottom:8}}>Ish beruvchi o'z portalidan yuklagan hujjatlar shu yerda ko'rinadi — siz ham yuklashingiz mumkin</div>
            <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:10}}>{EMPLOYER_DOCS.map(renderDocCard)}</div>
          </div>;
        })()}

        {/* CV */}
        {tab==="cv"&&<div>
          <div style={{display:"flex",justifyContent:"space-between",marginBottom:12}}>
            <span style={{fontSize:12,fontWeight:700,color:T.text}}>CV Ma'lumotlari</span>
            <div style={{display:"flex",gap:6}}>
              <a href="https://tally.so/r/Np7BZN" target="_blank" rel="noopener" style={{fontSize:10,color:T.accent,textDecoration:"none",background:`${T.accent}22`,border:`1px solid ${T.accent}44`,borderRadius:5,padding:"3px 8px"}}>🔗 Tally</a>
              <button onClick={()=>setShowCV(true)} style={{fontSize:10,color:"#fff",background:T.purple,border:"none",borderRadius:5,padding:"4px 10px",cursor:"pointer",fontWeight:700}}>📄 CV Ko'rish</button>
            </div>
          </div>
          <input type="file" accept="image/*" ref={photoRef} style={{display:"none"}} onChange={e=>{const fi=e.target.files[0];if(!fi)return;const r=new FileReader();r.onload=ev=>cv("photoData",ev.target.result);r.readAsDataURL(fi);}}/>
          <div onClick={()=>photoRef.current.click()} style={{width:70,height:70,borderRadius:7,border:`2px dashed ${T.border}`,display:"flex",flexDirection:"column",alignItems:"center",justifyContent:"center",cursor:"pointer",overflow:"hidden",background:T.card2,marginBottom:12}}>
            {(form.cv||{}).photoData?<img src={form.cv.photoData} style={{width:"100%",height:"100%",objectFit:"cover"}} alt=""/>:<div style={{display:"flex",flexDirection:"column",alignItems:"center"}}><span style={{color:T.muted}}>{I.up}</span><div style={{fontSize:9,color:T.muted,marginTop:2}}>Rasm</div></div>}
          </div>
          <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:8}}>
            {[["name","Ism"],["surname","Familiya"],["motherName","Onasining ismi"],["fatherName","Otasining ismi"],["birthplace","Tug'ilgan joy"],["birthdate","Tug'ilgan sana"],["nationality","Fuqarolik"],["gender","Jinsi"],["maritalStatus","Oilaviy holat"],["partnerName","Juftining ismi"],["children","Farzandlar soni"],["heightWeight","Bo'y va vazn"],["address","Manzil"],["motherTongue","Ona tili"],["languages","Bilgan tillar (vergul)"],["education","Ta'lim"],["position","Ishlashi mumkin"],["salary","Istanilgan maosh"],["email","Email"]].map(([k,lb])=>(
              <div key={k} style={["motherName","address","motherTongue","languages","education"].includes(k)?{gridColumn:"1/-1"}:{}}>
                <label style={labS}>{lb}</label>
                <input value={(form.cv||{})[k]||""} onChange={e=>cv(k,e.target.value)} style={inpS}/>
              </div>
            ))}
            {[["experience1","Ish tajribasi 1"],["experience2","Ish tajribasi 2"],["skills","Ko'nikmalar"],["notes","Qo'shimcha"]].map(([k,lb])=>(
              <div key={k} style={{gridColumn:"1/-1"}}><label style={labS}>{lb}</label><textarea value={(form.cv||{})[k]||""} onChange={e=>cv(k,e.target.value)} rows={2} style={{...inpS,resize:"vertical"}}/></div>
            ))}
          </div>
        </div>}

        {/* DOCUMENT CHECKLIST */}
        {tab==="checklist"&&<div>
          <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:12}}>
            <div style={{fontSize:11,color:T.muted}}>Hujjatlar holati — Bosib holatni o'zgartiring</div>
            <div style={{fontSize:10,fontWeight:700,color:doneCount===DOC_TYPES.length?T.green:T.muted}}>{doneCount}/{DOC_TYPES.length} tayyor</div>
          </div>
          <div style={{height:4,background:T.card2,borderRadius:2,overflow:"hidden",marginBottom:14}}>
            <div style={{height:"100%",width:`${(doneCount/DOC_TYPES.length)*100}%`,background:doneCount===DOC_TYPES.length?T.green:T.accent,borderRadius:2,transition:"width 0.3s"}}/>
          </div>
          {DOC_TYPES.map(dt=>{
            const doc=leadDocs[dt.key]||{status:"pending",notes:""};
            const st=DOC_STATUSES[doc.status]||DOC_STATUSES.pending;
            const bgColor=doc.status==="done"?`${T.green}12`:doc.status==="na"?T.card2:T.card;
            const borderColor=doc.status==="done"?`${T.green}44`:T.border;
            return (
              <div key={dt.key} style={{background:bgColor,border:`1px solid ${borderColor}`,borderRadius:8,padding:"10px 12px",marginBottom:7}}>
                <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",gap:8}}>
                  <div style={{flex:1}}>
                    <div style={{fontSize:12,fontWeight:700,color:T.text}}>{dt.label}</div>
                    <div style={{fontSize:9,color:T.muted}}>{dt.desc}</div>
                  </div>
                  <button
                    onClick={()=>updateDoc(dt.key,st.next,doc.notes)}
                    style={{padding:"4px 12px",borderRadius:6,fontSize:10,fontWeight:700,cursor:"pointer",flexShrink:0,
                      background:doc.status==="done"?`${T.green}22`:doc.status==="na"?T.card2:T.card,
                      color:doc.status==="done"?T.green:doc.status==="na"?T.muted:T.muted,
                      border:`1px solid ${doc.status==="done"?T.green+"44":T.border}`}}
                  >{st.label}</button>
                </div>
                {doc.status!=="pending"&&<input
                  placeholder="Izoh (sana, raqam...)"
                  value={doc.notes||""}
                  onChange={e=>setLeadDocs(p=>({...p,[dt.key]:{...doc,notes:e.target.value}}))}
                  onBlur={e=>updateDoc(dt.key,doc.status,e.target.value)}
                  style={{...inpS,marginTop:6,fontSize:10}}
                />}
              </div>
            );
          })}
        </div>}

        {/* VACANCIES */}
        {tab==="vacancies"&&<div>
          <div style={{fontSize:11,color:T.muted,marginBottom:12}}>Bu mijoz qo'shilgan vakansiyalar</div>
          {/* Add this client to a vacancy */}
          {!isPartner&&!isNew&&(()=>{
            const addedIds=new Set(vacCands.map(c=>String(c.vacancy_id)));
            const options=vacancies.filter(v=>!addedIds.has(String(v.id)));
            return <div style={{display:"flex",gap:6,marginBottom:14,background:T.card2,border:`1px solid ${T.border}`,borderRadius:8,padding:10}}>
              <select id="drawer-vac-add" style={{...inpS,flex:1}} defaultValue="">
                <option value="" disabled>Vakansiya tanlang...</option>
                {options.map(v=><option key={v.id} value={v.id}>{v.title}{v.company?` — ${v.company}`:""}</option>)}
              </select>
              <button onClick={async()=>{
                const sel=document.getElementById("drawer-vac-add");
                const vid=sel?.value; if(!vid)return;
                const v=vacancies.find(x=>String(x.id)===String(vid));
                try{
                  const saved=await candidatesAPI.create({vacancy_id:vid,lead_id:lead.id,name:form.name,phone:form.phone});
                  setVacCands(p=>[...p,{...saved,vacancy_title:v?.title,company:v?.company,country:v?.country}]);
                  sel.value="";
                }catch(err){alert("Qo'shilmadi: "+err.message);}
              }} style={{padding:"8px 14px",borderRadius:6,background:T.accent,color:"#fff",border:"none",cursor:"pointer",fontSize:11,fontWeight:700,flexShrink:0}}>+ Qo'shish</button>
            </div>;
          })()}
          {vacCands.length===0?(
            <div style={{textAlign:"center",padding:"30px 0",color:T.muted,fontSize:12}}>Hech qanday vakansiyaga qo'shilmagan</div>
          ):vacCands.map(c=>{
            // Derived from the shared pipeline stages so a candidate badge here
            // matches the same person's stage everywhere else.
            const CAND_COLORS=Object.fromEntries(STAGES.map(st=>[st.key,st.c]));
            const CAND_LABELS=Object.fromEntries(STAGES.map(st=>[st.key,st.label]));
            const sc=CAND_COLORS[c.status]||"#6b7280";
            return(
              <div key={c.id} style={{background:T.card,border:`1px solid ${T.border}`,borderRadius:8,padding:"10px 12px",marginBottom:8,borderLeft:`3px solid ${sc}`}}>
                <div style={{display:"flex",justifyContent:"space-between",alignItems:"flex-start"}}>
                  <div>
                    <div style={{fontSize:12,fontWeight:700,color:T.text}}>{c.vacancy_title||c.vacancy_id}</div>
                    <div style={{fontSize:9,color:T.muted}}>{c.company||""}{c.country?" · "+c.country:""}</div>
                    {c.note&&<div style={{fontSize:9,color:T.muted,marginTop:2}}>{c.note}</div>}
                  </div>
                  <span style={{fontSize:9,fontWeight:700,padding:"2px 8px",borderRadius:10,background:`${sc}22`,color:sc,border:`1px solid ${sc}44`,flexShrink:0}}>
                    {CAND_LABELS[c.status]||c.status}
                  </span>
                </div>
              </div>
            );
          })}
        </div>}

        {/* TASKS */}
        {tab==="tasks"&&!isPartner&&<div>
          <div style={{background:T.card2,border:`1px solid ${T.border}`,borderRadius:8,padding:10,marginBottom:12}}>
            <input value={tTitle} onChange={e=>setTTitle(e.target.value)} placeholder="Vazifa nomi..." style={{...inpS,marginBottom:6}}/>
            <div style={{display:"grid",gridTemplateColumns:"1fr 1fr auto",gap:6}}>
              <input type="date" value={tDue} onChange={e=>setTDue(e.target.value)} style={inpS}/>
              <select value={tAsgn} onChange={e=>setTAsgn(e.target.value)} style={inpS}>{team.filter(t=>!["partner","employer"].includes(t.role)&&t.active!==false).map(t=><option key={t.id} value={t.id}>{t.name}</option>)}</select>
              <button onClick={addTask} style={{padding:"8px 11px",borderRadius:6,background:T.accent,color:"#fff",border:"none",cursor:"pointer",fontSize:11,fontWeight:700}}>+</button>
            </div>
          </div>
          {pendingTasks.map(t=>(
            <div key={t.id} style={{background:`${T.yellow}10`,borderRadius:7,padding:"9px 10px",marginBottom:5,border:`1px solid ${T.yellow}44`,borderLeft:`3px solid ${T.yellow}`}}>
              <div style={{fontSize:11,fontWeight:600,color:T.text,marginBottom:2}}>{t.title}</div>
              <div style={{display:"flex",gap:7,alignItems:"center",justifyContent:"space-between"}}>
                <span style={{fontSize:9,color:T.yellow,fontWeight:700}}>⏳ Mijoz saqlanganda yaratiladi</span>
                <button onClick={()=>setPendingTasks(p=>p.filter(x=>x.id!==t.id))} style={{background:"none",border:"none",color:T.muted,cursor:"pointer",fontSize:11}}>✕</button>
              </div>
            </div>
          ))}
          {leadTasks.map(t=>{const od=isOD(t.due)&&t.status!=="done"; return(
            <div key={t.id} style={{background:T.card2,borderRadius:7,padding:"9px 10px",marginBottom:5,border:`1px solid ${T.border}`,borderLeft:`3px solid ${od?T.red:T.accent}`}}>
              <div style={{fontSize:11,fontWeight:600,color:T.text,marginBottom:2}}>{t.title}</div>
              <div style={{display:"flex",gap:7,alignItems:"center"}}><Av id={t.assignee} team={team} size={15}/><span style={{fontSize:9,color:od?T.red:T.muted}}>{I.clock} {fmtD(t.due)}{od?" ⚠️":""}</span></div>
            </div>
          );})}
        </div>}

        {/* NOTES */}
        {tab==="notes"&&!isPartner&&<div>
          <div style={{display:"flex",gap:7,marginBottom:12}}>
            <textarea value={note} onChange={e=>setNote(e.target.value)} placeholder="Izoh yozing..." rows={2} style={{...inpS,flex:1,resize:"none"}}/>
            <button onClick={addNote} style={{padding:"0 13px",borderRadius:7,background:T.accent,color:"#fff",border:"none",cursor:"pointer",fontWeight:700}}>+</button>
          </div>
          {[...(form.history||[])].reverse().map((item,i)=>{const u=team.find(t=>t.id===item.by); return(
            <div key={i} style={{display:"flex",gap:7,marginBottom:8}}>
              <Av id={item.by} team={team} size={22}/>
              <div style={{flex:1}}><div style={{background:T.card2,border:`1px solid ${T.border}`,borderRadius:7,padding:"7px 10px",fontSize:12,color:T.text,lineHeight:1.5}}>{item.text}</div>
                <div style={{fontSize:9,color:T.muted,marginTop:2}}>{u?.name} · {fmtD(item.at)}</div></div>
            </div>
          );})}
        </div>}

        {/* STATUS HISTORY TIMELINE */}
        {tab==="history"&&<div>
          <div style={{fontSize:11,color:T.muted,marginBottom:12}}>Har bir status o'zgarishi sana va mas'ul bilan (avtomatik yoziladi)</div>
          {statusHistory.length===0&&<div style={{textAlign:"center",color:T.muted,fontSize:12,padding:30}}>Hali status o'zgarishlari yozilmagan</div>}
          {statusHistory.map((h,i)=>{
            const stC=STAGES.find(s=>s.key===h.status)?.c||T.muted;
            const dt=String(h.at);
            const prev=statusHistory[i+1];
            const daysDiff=prev?Math.round((new Date(h.at)-new Date(prev.at))/864e5):null;
            return(
              <div key={i} style={{display:"flex",gap:10,position:"relative"}}>
                {/* timeline rail */}
                <div style={{display:"flex",flexDirection:"column",alignItems:"center",width:14,flexShrink:0}}>
                  <div style={{width:11,height:11,borderRadius:"50%",background:stC,border:`2px solid ${T.card}`,boxShadow:`0 0 0 2px ${stC}55`,marginTop:4,flexShrink:0}}/>
                  {i<statusHistory.length-1&&<div style={{width:2,flex:1,background:T.border,minHeight:14}}/>}
                </div>
                <div style={{paddingBottom:14,flex:1,minWidth:0}}>
                  <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",gap:8,flexWrap:"wrap"}}>
                    <span style={{fontSize:11,fontWeight:800,color:stC,background:`${stC}15`,border:`1px solid ${stC}44`,borderRadius:8,padding:"2px 10px"}}>{h.status}</span>
                    <span style={{fontSize:10,color:T.muted,whiteSpace:"nowrap"}}>{dt.slice(0,10)} {dt.slice(11,16)}</span>
                  </div>
                  <div style={{fontSize:9,color:T.muted,marginTop:3}}>
                    {h.by&&<span>👤 {h.by}</span>}
                    {daysDiff!=null&&daysDiff>0&&<span style={{marginLeft:8,color:daysDiff>14?T.red:T.muted}}>⏱ oldingi statusdan {daysDiff} kun</span>}
                  </div>
                </div>
              </div>
            );
          })}
        </div>}
      </div>
      {/* Footer */}
      <div style={{padding:"10px 16px",borderTop:`1px solid ${T.border}`,display:"flex",gap:7,background:T.card,flexShrink:0}}>
        <button onClick={onClose} style={{flex:1,padding:"9px",borderRadius:7,background:T.card2,color:T.text,border:`1px solid ${T.border}`,cursor:"pointer",fontSize:12,fontWeight:600}}>Bekor</button>
        <button disabled={saving||loadingFull} onClick={async()=>{ if(saving||loadingFull) return;
          const cleanCv = normalizeMinistryCv(form.cv);
          const bad = validateMinistryCv(cleanCv, lead?.cv);
          if(bad){ alert(bad.message); return; }
          setSaving(true); try{
          const saved = await onSave({...form,cv:cleanCv});
          const realId = saved?.id;
          if(pendingTasks.length && realId && !String(realId).startsWith("tmp-")){
            pendingTasks.forEach(pt=>onAddTask({...pt,leadId:realId}));
            setPendingTasks([]);
          }
        } finally { setSaving(false); } }} style={{flex:2,padding:"9px",borderRadius:7,background:T.accent,color:"#fff",fontWeight:700,border:"none",cursor:(saving||loadingFull)?"default":"pointer",fontSize:12,opacity:(saving||loadingFull)?0.6:1}}>{saving?"⏳ Saqlanmoqda...":loadingFull?"⏳ Yuklanmoqda...":"💾 Saqlash"}</button>
      </div>
    </div>
  </div>;
}

export { Drawer };
