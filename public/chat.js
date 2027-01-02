const chatMessages=document.getElementById("messages");const userInput=document.getElementById("input");const sendButton=document.getElementById("send");const welcome=document.getElementById("welcome");const capability=document.getElementById("capability");let mode="chat",isProcessing=false;

document.querySelectorAll(".mode").forEach(b=>b.addEventListener("click",()=>{document.querySelectorAll(".mode").forEach(x=>x.classList.remove("active"));b.classList.add("active");mode=b.dataset.mode;capability.textContent=mode==="chat"?"Cloud AI":mode==="code"?"Coding agent":"Computer agent";userInput.placeholder=mode==="code"?"Describe the code you want me to build or fix...":mode==="agent"?"Tell me what to do on your phone or PC...":"What do you want me to do?"}));
userInput.addEventListener("input",()=>{userInput.style.height="auto";userInput.style.height=Math.min(userInput.scrollHeight,160)+"px"});userInput.addEventListener("keydown",e=>{if(e.key==="Enter"&&!e.shiftKey){e.preventDefault();sendMessage()}});sendButton.addEventListener("click",sendMessage);
function addMessage(role,text){if(welcome)welcome.remove();const row=document.createElement("div");row.className=`message ${role}`;if(role==="assistant"){const av=document.createElement("div");av.className="avatar";av.textContent="🌫️";row.appendChild(av)}const bubble=document.createElement("div");bubble.className="bubble";bubble.textContent=text;row.appendChild(bubble);chatMessages.appendChild(row);chatMessages.scrollTop=chatMessages.scrollHeight;return bubble}
function addActivity(text){const el=document.createElement("div");el.className="activity";el.innerHTML=`<b>${mode==="agent"?"👁 Agent":"🧠 Working"}</b> · ${escapeHtml(text)}`;chatMessages.appendChild(el);chatMessages.scrollTop=chatMessages.scrollHeight}
function escapeHtml(s){return s.replace(/[&<>\"]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;","\\\"":"&quot;"}[c]||c))}
let request=null,sentAt=0;
// While Misty is working the send button is a stop button.
function setBusy(on){isProcessing=on;userInput.disabled=on;sendButton.textContent=on?"■":"➤";sendButton.title=on?"Stop":"Send"}
async function sendMessage(){
	if(isProcessing){if(Date.now()-sentAt>600)request.abort();return} // A double tap on Send is not a stop.
	const message=userInput.value.trim();
	if(!message)return;
	request=new AbortController();sentAt=Date.now();
	setBusy(true);
	addMessage("user",message);
	userInput.value="";userInput.style.height="auto";
	if(mode!=="chat")addActivity(mode==="code"?"Preparing a coding task...":"Preparing computer-use task...");
	const bubble=addMessage("assistant","");
	try{
		await MistyClient.ask(MistyConnect.load(),message,{mode,signal:request.signal,onProgress:p=>{if(!bubble.dataset.answer)bubble.textContent=p+"…"},onText:t=>{bubble.dataset.answer="1";bubble.textContent=t;chatMessages.scrollTop=chatMessages.scrollHeight}});
	}catch(e){
		const note=e.code?e.message:"Something went wrong in the app. Try again.";
		bubble.textContent=bubble.dataset.answer?bubble.textContent+"\n\n"+note:note;
		userInput.value=message; // Nothing typed is lost.
		MistyConnect.openFor(e);
	}finally{
		setBusy(false);
		if(!document.querySelector("dialog[open]"))userInput.focus();
	}
}
document.getElementById("connection").addEventListener("click",()=>MistyConnect.open());
