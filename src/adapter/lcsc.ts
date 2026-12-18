// 系统库仅收到封装、标称值或公开料号。禁止将完整网表、文件路径或工程名发给检索服务。
import type { EdaRunner } from '../bridge/runner.js';
import { ohms } from './electrical.js';

// 已用本机 4.1.128 系统库逐项核对 Supplier Part、Value、0603 与 Basic Part 分类。
const basic: Record<string,string> = {
  '100R':'C22775','220R':'C22962','330R':'C23138','470R':'C23179','1000R':'C21190',
  '1500R':'C22843','4700R':'C23162','10000R':'C25804',
  '22pF':'C1653','100nF':'C14663','10uF':'C19702','22uF':'C59461',
};

export interface PartMatch {
  lcscId:string;
  lcscSource:'live_search'|'basic_library_fallback';
}

interface Hit { id:string; pack:string; value:string }

/** 只对格式明确的阻容做检索，封装不同或数值不符的候选绝不采用。 */
export async function resolveParts(runner:EdaRunner, values:string[]): Promise<Map<string,PartMatch>> {
  const requests = [...new Set(values)].map(value=>({ value, id:basic[value] }));
  const result = new Map<string,PartMatch>();
  if (!requests.length) return result;
  let id: string | undefined;
  try {
    id = await runner.open();
    const hits = await runner.invoke<Hit[][]>(id, `
      const matches = [];
      for (const q of ${JSON.stringify(requests)}) {
        const filter = q.id ? {supplierId:q.id} : {supplierFootprint:'0603',value:q.value.replace(/R$/,'Ω')};
        // 系统库服务偶尔长时间不返回。仅限制单个只读请求，保留前面已命中的结果。
        const items = await Promise.race([
          eda.lib_Device.searchByProperties(filter,undefined,undefined,undefined,10,1),
          new Promise(resolve=>setTimeout(()=>resolve([]),8000)),
        ]);
        matches.push(items.map(item=>{
          const p=item.otherProperty || {};
          return {id:p['Supplier Part'],pack:p['Supplier Footprint'],value:p.Value};
        }));
      }
      return matches;
    `);
    requests.forEach(({value},i)=>{
      const hit = hits[i]?.find(h=>{
        if (h.pack!=='0603'||!/^C\d+$/.test(h.id)||!h.value) return false;
        if (!value.endsWith('R')) return h.value.replace(/μ|µ/g,'u')===value;
        return /Ω$/.test(h.value) && ohms(h.value)===ohms(value);
      });
      if (hit) result.set(value,{lcscId:hit.id,lcscSource:'live_search'});
    });
  } catch (error) {
    console.error('系统库查询失败，改用已核验的基础库：'+String(error).slice(0,160));
  } finally {
    if (id) await runner.close(id);
  }
  for (const q of requests) {
    if (!result.has(q.value) && q.id) result.set(q.value,{lcscId:q.id,lcscSource:'basic_library_fallback'});
  }
  return result;
}
