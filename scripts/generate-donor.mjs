// 按 4.1.128 的 doc format 声明生成自包含的教学夹具，不查云库，不引用用户账户或外部工程。
// 符号、焊盘仅用于验证拓扑和相对位置，未按制造公差设计，不能直接制板。
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

// 目标板保留独立图元 ID，重复位号用来验证规划器的位号避让。
const targets = [
  ['mcu-bare',1900,1200,[
    ['U1','MCU','3V3 GND MCU_TX MCU_RX 5V GND',260,300,0,'VCC GND TX RX VIN GND','MCU-6'],
    ['C1','100nF','3V3 GND',260,500,0],
  ]],
  ['sensor-host-3v3',1600,1100,[
    ['U2','MCU','3V3 GND SDA SCL',260,300,0,'VCC GND SDA SCL','MCU-4'],
    ['R1','4.7k','3V3 SDA',250,500,0],
    ['R2','4.7k','3V3 SCL',250,600,0],
  ]],
  ['narrow-2v5',350,1300,[
    ['U3','MCU','5V GND 2V5 GND',175,160,0,'VIN GND VDD GND','MCU-4'],
    ['R4','10k','2V5 GND',175,300,0],
  ]],
  ['industrial-24v',1800,1100,[
    ['U1','PLC','VIN_24V GND',250,300,0,'VIN GND','PLC-2'],
  ]],
];

/** 与源板共用符号、焊盘和原生数据流生成逻辑，目标板独立配置尺寸及网络。 */
async function generate(name,width,heightMil,devices) {
  const root = fileURLToPath(new URL('../fixtures/'+(devices?'targets/':'')+name+'.eprj3/', import.meta.url));
  const uid = key => createHash('sha256').update((devices?name+':':'')+key, 'utf8').digest('hex').slice(0, 16);
  const json = JSON.stringify;
  const board = uid('Board'), sch = uid('Main'), page = uid('P1'), pcb = uid('PCB1');
  const index = {
    name, format: 'folder', content: 'CircuitGraft 本地拓扑验收夹具',
    boards: [], ticket: 1, g_ticket: 1, pcb_count: 1, default_sheet: '',
    profile: {
      boards: { [board]: { uuid: board, title: 'Board1', zIndex: 1 } },
      schematics: { [sch]: { uuid: sch, name: 'Main', board, source: '' } },
      sheets: { [page]: { uuid: page, title: 'P1', schematic_uuid: sch, zIndex: 1, source: '' } },
      pcbs: { [pcb]: { uuid: pcb, title: 'PCB1', board, parent_uuid: '', source: '' } },
      panels: {}, blockSymbols: {}, simSchematics: {}, simulations: {},
    },
  };

  // 每行依次为位号、型号或值、引脚顺序网络、PCB 中心坐标（mil）、旋转角、引脚名称、封装。
  // 空串表示未连接的引脚，避免人为造出跨模块的 NC 公共网络。
  const parts = devices ?? [
    ['U1','CH340G','GND TX RX V3 USB_DP USB_DM XI XO - - - - - - GND 5V',1000,1000,0,
      'GND TXD RXD V3 UD+ UD- XI XO CTS DSR RI DCD DTR RTS R232 VCC','SOP-16'],
    ['C1','100nF','5V GND',1200,1080,90],
    ['C2','100nF','V3 GND',780,1080,90],
    ['Y1','12MHz','XI XO',840,780,0],
    ['C3','22pF','XI GND',720,780,90],
    ['C4','22pF','XO GND',960,780,90],
    // 两个保护管错开晶振电容，旧位置会让焊盘边缘相碰，不能靠放宽间距规则消警。
    ['D1','ESD','USB_DP GND',610,1000,90],
    ['D2','ESD','USB_DM GND',610,840,90],
    ['U2','LM75A','SDA SCL ALERT GND GND GND GND 5V',2300,1000,90,
      'SDA SCL OS GND A2 A1 A0 VCC','SOIC-8'],
    ['C5','100nF','5V GND',2120,1050,0],
    ['R1','4.7k','5V SDA',2210,1180,90],
    ['R2','4.7k','5V SCL',2300,1180,90],
    ['R3','1k','5V LED_A',2500,1040,0],
    ['LED1','Red LED','LED_A ALERT',2500,930,180,'A K','LED-0603'],
    ['U3','AMS1117-ADJ','FB 3V3 5V',3600,1000,0,'ADJ OUT IN','SOT-223'],
    ['R4','240R','3V3 FB',3430,930,90],
    ['R5','390R','FB GND',3430,1050,90],
    ['C6','10uF','5V GND',3760,1000,90],
    ['C7','22uF','3V3 GND',3600,1170,0],
  ];

  // DOCHEAD 无 id，复合键按原生协议写为 JSON 数组串。每条记录只追加一个竖线与 LF。
  let ticket = 0;
  const row = (type, id, data) => json({type, ticket: ++ticket, id}) + '||' + json(data) + '|\n';
  const head = (docType, uuid) => row('DOCHEAD', undefined, {docType, uuid, client: uid('fixture'), editVersion:'4.1.128'});
  const meta = data => row('META','META',data);
  const canvas = row('CANVAS','CANVAS',{originX:0,originY:0,yAxisDirection:'up'});
  const physicalCanvas = row('CANVAS','CANVAS',{originX:0,originY:0,unit:'mil',gridXSize:10,gridYSize:10,
    snapXSize:5,snapYSize:5,gridType:'GRID',multiGridType:'GRID',highlightValue:1,layerBrightness:'NORMAL'});
  const base = {locked:false,zIndex:1,yAxisDirection:'up'};
  const style = {strokeColor:null,strokeStyle:null,fillColor:null,strokeWidth:null,fillStyle:null};
  const layer = {locked:false,zIndex:1,groupId:'',layerId:1};
  const attr = (parentId,key,value,x=null,y=null,partId) => row('ATTR',uid(parentId+key),{
    ...base,partId,parentId,key,value,x,y,keyVisible:false,valueVisible:x!==null,rotation:0,color:null,
    fillColor:null,fontFamily:null,fontSize:7,underline:null,italic:null,fontWeight:null,align:'CENTER_MIDDLE',
  });
  let library = '', footprints = '';
  let sheet = head('SCH_PAGE',page)+meta({title:'P1',schematic:sch,source:'',zIndex:1})+canvas;
  let layout = head('PCB',pcb)+meta({title:'PCB1',board,parent:'',source:'',zIndex:1})+physicalCanvas;
  const nets = new Set();
  let column = -1, count = 0;
  for (const [ref,value,connections,x,y,angle,names,pack='0603'] of parts) {
    const pins = connections.split(' '), labels = names?.split(' ') ?? ['1','2'];
    const id=uid(ref), symbol=uid(ref+'s'), footprint=uid(ref+'f'), device=uid(ref+'d'), partId='-1';
    const info = {title:value,description:'',tags:[],source:''};
    const properties = {Symbol:symbol,Footprint:footprint,Value:value,Name:value,
      'Manufacturer Part':value,'Add into BOM':'yes','Convert to PCB':'yes'};
    if (value==='AMS1117-ADJ') properties['Max Input Voltage']='15V';
    const attrs = {DeviceName:json({uuid:device,name:value,source:''}),Devices:'[]',
      FootprintName:json({uuid:footprint,name:pack,source:''}),Footprints:'[]',
      SymbolName:json({uuid:symbol,name:value,source:''}),Symbols:'[]'};
    if (ref.startsWith('U')) { column++; count=0; }
    const sx=240+column*640+(count%2)*270, sy=1100-Math.floor(count/2)*300;
    count++;
    // 两侧引脚的外端点与相应同名网络的线段重合。符号采用自绘矩形，摆放与布线共用坐标。
    const half=Math.ceil(pins.length/2), height=half*20;
    library+=head('SYMBOL',symbol)+meta({...info,docType:2})+canvas+row('PART',partId,{title:value+'.1'})
      +row('RECT',uid(ref+'body'),{...base,...style,partId,dotX1:-40,dotX2:40,dotY1:height/2,dotY2:-height/2,
        radiusX:0,radiusY:0,rotation:0})+attr(partId,'Symbol',symbol,null,null,partId)
      +attr(partId,'Designator',ref.replace(/\d+$/,'?'),null,null,partId);
    let fp=head('FOOTPRINT',footprint)+meta({...info,title:pack})+physicalCanvas;
    sheet+=row('COMPONENT',id,{...base,partId,x:sx,y:sy,rotation:0,isMirror:false,attrs});
    layout+=row('COMPONENT',id,{...layer,x,y,angle,attrs:{DeviceName:attrs.DeviceName,Devices:'[]',Footprints:'[]','Unique ID':id},footprintPrimitives:false});
    for(const [key,v] of Object.entries({...properties,Device:device,Designator:ref,'Unique ID':id})) {
      const shown=key==='Designator'||key==='Value';
      sheet+=attr(id,key,v,shown?sx:null,shown?sy+height/2+(key==='Designator'?22:10):null);
      if (key==='Unique ID'||key==='Symbol') continue;
      layout+=row('ATTR',id+(key==='Designator'?'ee1':uid(key).slice(0,6)),{...layer,partitionId:'',groupID:0,layerId:3,parentId:id,key,value:v,x,y:y+height+50,
        keyVisible:false,valueVisible:key==='Designator',fontFamily:'default',fontSize:30,strokeWidth:5,
        bold:false,italic:false,origin:'CENTER_MIDDLE',angle:0,reverse:false,expansion:0,mirror:false});
    }
    pins.forEach((net,i)=>{
      const num=String(i+1),side=i<half?-1:1,px=side*60,py=(half-1)*10-(i%half)*20;
      const pin=uid(ref+'pin'+num), pad=uid(ref+'pad'+num), wire=uid(ref+'wire'+num);
      library+=row('PIN',pin,{...base,partId,display:true,x:px,y:py,length:20,rotation:side===1?0:180,
        color:null,pinShape:'NONE'})+attr(pin,'Pin Number',num,px-side*10,py+5,partId)
        +attr(pin,'Pin Name',labels[i],px-side*32,py,partId)+attr(pin,'Pin Type','Passive',null,null,partId);
      fp+=row('PAD',pad,{...layer,netName:'',num,centerX:side*(pins.length===2?30:100),
        centerY:py*2.5,padAngle:0,hole:null,defaultPad:{padType:'RECT',width:30,height:30,radius:0},
        specialPad:[],padOffsetX:0,padOffsetY:0,relativeAngle:0,plated:false,padType:'NORMAL',
        topSolderExpansion:null,bottomSolderExpansion:null,topPasteExpansion:null,bottomPasteExpansion:null,
        connectMode:null,spokeSpace:null,spokeWidth:null,spokeAngle:null,padLen:0});
      if(net==='-')return;
      nets.add(net);
      sheet+=row('WIRE',wire,base)+row('LINE',uid(wire),{...style,lineGroup:wire,
        startX:sx+px,startY:sy+py,endX:sx+px+side*30,endY:sy+py,yAxisDirection:'up'})
        +attr(wire,'NET',net,sx+px+side*23,sy+py+5);
      layout+=row('PAD_NET',json(['PAD_NET',id,num,pad]),{padNet:net,padLen:0});
    });
    footprints+=fp;
    library+=head('DEVICE',device)+meta({title:value,source:'',tags:[],images:[],attributes:properties});
  }
  for(const net of nets)layout+=row('NET',json(['NET',net]),{netType:null,specialColor:null,retLine:true,
    differentialName:null,isPositiveNet:false,equalLengthGroupName:null});
  // 4.1.128 极速布线器能识别显式 BOARD_OUTLINE 折线。首尾重复同一点，避免隐式补边。
  if (devices) {
    layout+=row('POLY',uid('outline'),{...layer,layerId:11,groupId:0,partitionId:null,netName:'',
      width:5,polyType:'BOARD_OUTLINE',path:[0,0,'L',width,0,width,heightMil,0,heightMil,0,0]});
  }
  // 目标板已在顶层连接两颗上拉的 3V3 端。自动布线后须逐字段核对这条已有铜线。
  if (name==='sensor-host-3v3') {
    layout+=row('LINE',uid('pullup-link'),{partitionId:'',groupId:0,netName:'3V3',layerId:1,
      startX:220,startY:500,endX:220,endY:600,width:10,locked:false,zIndex:-1});
  }
  index.ticket=index.g_ticket=ticket;
  await mkdir(join(root,'sch/Main'),{recursive:true});
  await mkdir(join(root,'pcb'),{recursive:true});
  await writeFile(join(root,name+'.eprj3'),json(index,null,2)+'\n','utf8');
  await writeFile(join(root,'sch/Main/P1.esch2'),library+footprints+sheet,'utf8');
  await writeFile(join(root,'pcb/PCB1.epcb2'),library+footprints+layout,'utf8');
}

if (process.argv.includes('--targets')) {
  for (const target of targets) await generate(...target);
} else await generate('donor-hub');
