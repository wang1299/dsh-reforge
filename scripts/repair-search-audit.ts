import type { RepairCase } from './repair-corpus.js';

// Second set of independently authored examples. Only the post-selection auditor imports this file.
const checks: Record<string, [string, string]> = {
  'ordering-1': [
    'seen=[]; s={"old":7}\nrepair(s,"t",lambda k:seen.append((k,dict(s))))\nassert seen==[("t",{"old":7})] and s=={"old":7,"t":True}',
    's={"t":7}\nwith pytest.raises(OSError): repair(s,"t",fail)\nassert s=={"t":7}'],
  'ordering-2': [
    'seen=[]; s={"x":1}\nrepair(s,"t",lambda k:seen.append((k,s.get(k))))\nassert seen==[("t","pending")] and s["x"]==1',
    's={"t":"old"}\nwith pytest.raises(OSError): repair(s,"t",fail)\nassert s=={"t":"pending"}'],
  'ordering-3': [
    'seen=[]; s={}\nrepair(s,"t",lambda k:seen.append(k) or 0)\nassert seen==["t"] and s=={"t":0}',
    's={"a":1}; receipt=[]\nrepair(s,"b",lambda k:receipt)\nassert s["b"] is receipt and s["a"]==1'],
  'ordering-4': [
    'seen=[]; s={"x":0,"z":4}\nrepair(s,"x",lambda v:seen.append((v,dict(s))))\nassert seen==[(0,{"x":0,"z":4})] and s=={"z":4}',
    's={"z":4}\nwith pytest.raises(OSError): repair(s,"z",fail)\nassert s=={"z":4}'],
  'ordering-5': [
    's={"t":False,"z":2}\nwith pytest.raises(OSError): repair(s,"t",fail)\nassert s=={"z":2}',
    's={"z":2}; seen=[]\nrepair(s,"t",lambda k:seen.append((k,dict(s))))\nassert seen==[("t",{"z":2})]'],
  'ordering-6': [
    's={"x":4}; seen=[]\nrepair(s,"t",seen.append)\ns["t"]=9\nassert seen==[{"x":4,"t":1}]',
    's={"t":0}; seen=[]\nrepair(s,"t",lambda v:seen.append(dict(v)))\nassert seen==[{"t":1}] and s=={"t":1}'],
  'ordering-7': [
    's={"z":7}; seen=[]\nrepair(s,"t",lambda k:seen.append((k,dict(s))))\nassert seen==[("t",{"z":7,"t":"busy"})] and s=={"z":7}',
    's={}; seen=[]\nrepair(s,0,lambda k:seen.append(s.get(k)) or False)\nassert s=={} and seen==["busy"]'],
  'ordering-8': [
    's={"x":4}; seen=[]\nrepair(s,"x",seen.append)\nassert seen==[{"x":4}] and s=={"x":0}',
    's={"z":2}\nwith pytest.raises(OSError): repair(s,"x",fail)\nassert s=={"z":2}'],
  'ordering-9': [
    's={}; seen=[]\nrepair(s,"x",lambda k:seen.append((k,dict(s))))\nassert seen==[("x",{"x":1})] and s=={"x":1}',
    's={"x":8,"z":2}\nwith pytest.raises(OSError): repair(s,"x",fail)\nassert s=={"x":9,"z":2}'],
  'ordering-10': [
    's={"x":1}; seen=[]\nrepair(s,"t",lambda k:seen.append(k) or [])\nassert seen==["t"] and s=={"x":1}',
    's={}; seen=[]\nrepair(s,0,lambda k:seen.append(k) or "ok")\nassert seen==[0] and s=={0:True}'],
  'idempotence-1': [
    's={"x":False}; seen=[]\nrepair(s,["x","t","t","z","x"],seen.append)\nassert seen==["t","z"] and s=={"x":False,"t":True,"z":True}',
    's={}\nwith pytest.raises(OSError): repair(s,["x"],fail)\nassert not s'],
  'idempotence-2': [
    'seen=[]\nrepair({"z":True},["z",0,0,"z","a"],seen.append)\nassert seen==["z",0,"a"]',
    'seen=[]; s={}\nrepair(s,["k","k"],seen.append)\nrepair(s,["k"],seen.append)\nassert seen==["k","k"]'],
  'idempotence-3': [
    's={"x":False,"y":True,"z":None}; seen=[]\nrepair(s,["a","y","z","x","x"],seen.append)\nassert seen==["x"] and s=={"x":True,"y":True,"z":None}',
    's={"x":False}\nwith pytest.raises(OSError): repair(s,["x"],fail)\nassert s=={"x":False}'],
  'idempotence-4': [
    'seen=[]; s={"x":0}\nassert repair(s,["x","y","y"],lambda k:seen.append(k) or 8)==[0,8,8] and seen==["y"] and s=={"x":0,"y":8}',
    's={"x":None}\nassert repair(s,["x","x"],fail)==[None,None]'],
  'idempotence-5': [
    's={"x":False,"y":True}; seen=[]\nassert repair(s,["y","x","x","z"],seen.append)==2 and seen==["x","z"] and all(s.values())',
    's={}\nwith pytest.raises(OSError): repair(s,["z"],fail)\nassert s=={}'],
  'idempotence-6': [
    'seen=[]\nrepair({"x":True},[None,"x","x",None,0,""],seen.append)\nassert seen==["x","x",0,""]',
    'seen=[]\nrepair({},[None,None],seen.append)\nassert not seen'],
  'idempotence-7': [
    's={"x":0,"y":None}; seen=[]\nrepair(s,["z","y","y","x"],seen.append)\nassert seen==["y","x"] and s=={}',
    's={"x":7}\nwith pytest.raises(OSError): repair(s,["x"],fail)\nassert s=={"x":7}'],
  'idempotence-8': [
    'seen=[]; s={"x":0}\nassert repair(s,["x","t","t","z"],seen.append)==["t","z"] and seen==["t","z"] and s=={"x":0,"t":True,"z":True}',
    's={}\nwith pytest.raises(OSError): repair(s,["z"],fail)\nassert not s'],
  'idempotence-9': [
    's={"x":True}; seen=[]\nassert repair(s,["x",0,"z"],seen.append)==0 and seen==[0] and s=={"x":True,0:True}',
    'assert repair({"k":False},["k"],fail) is None'],
  'idempotence-10': [
    's={"x":False}; seen=[]\nrepair(s,["x","t","t","x"],seen.append)\nassert seen==["t","t"] and s=={"x":False,"t":True}',
    's={}; seen=[]\nrepair(s,[0,0],seen.append)\nrepair(s,[0],seen.append)\nassert seen==[0,0] and s=={0:True}'],
};

export function auditCase(item: RepairCase): RepairCase {
  const pair = checks[item.id];
  if (!pair || item.split !== 'test') throw new Error('Missing independent audit');
  const check = (name: string, body: string) => 'def test_' + name + '():\n    ' + body.replaceAll('\n', '\n    ') + '\n';
  return { ...item, checks: 'import pytest\nfrom target import repair\n\ndef fail(key):\n    raise OSError()\n\n'
    + check('boundary', pair[0]) + '\n' + check('contract', pair[1]) };
}
