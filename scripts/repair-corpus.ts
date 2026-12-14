/** Authored synthetic contracts. Each row contains its own fault, solution and two external assertions. */
export type Split = 'train' | 'dev' | 'test';
export interface RepairCase {
  id: string; family: string; split: Split; prompt: string; before: string; reference: string; checks: string;
}
type Row = [goal: string, broken: string, corrected: string, edge: string, regression: string];
const cases: RepairCase[] = [];
function family(name: string, split: Split, args: string, rows: Row[]) {
  if (rows.length !== 10) throw new Error('Ten contracts required per family');
  const code = (body: string) => 'def repair(' + args + '):\n    ' + body.replaceAll('\n', '\n    ') + '\n';
  for (const [index, [goal, broken, corrected, edge, regression]] of rows.entries()) {
    const check = (id: string, text: string) => 'def test_' + id + '():\n    ' + text.replaceAll('\n', '\n    ') + '\n';
    cases.push({ id: name + '-' + (index + 1), family: name, split, prompt: goal, before: code(broken), reference: code(corrected),
      checks: 'import pytest\nfrom target import repair\n\n' + check('boundary', edge) + '\n' + check('contract', regression) });
  }
}

family('bounds', 'train', 'x, limit', [
  ['Allow integer x up to and including limit.', 'return x < limit', 'return x <= limit', 'assert repair(4,4)', 'assert not repair(5,4) and repair(3,4)'],
  ['Return true strictly above the limit.', 'return x >= limit', 'return x > limit', 'assert not repair(0,0)', 'assert repair(1,0) and not repair(-1,0)'],
  ['Clamp x to the inclusive interval zero to nonnegative limit.', 'if x > limit:\n    return limit\nreturn x', 'if x<0:\n    return 0\nif x>limit:\n    return limit\nreturn x', 'assert repair(-1,2)==0', 'assert repair(5,3)==3 and repair(1,3)==1'],
  ['Count remaining slots, never return a negative number.', 'return limit-x', 'if x>limit:\n    return 0\nreturn limit-x', 'assert repair(7,3)==0', 'assert repair(2,5)==3'],
  ['Given a zero-based index and length, reject out-of-range negative indexes too.', 'return x < limit', 'return 0 <= x < limit', 'assert not repair(-1,4)', 'assert repair(0,2) and not repair(2,2)'],
  ['Return the larger of two signed integers.', 'if x < limit:\n    return x\nreturn limit', 'if x > limit:\n    return x\nreturn limit', 'assert repair(-2,-1)==-1', 'assert repair(4,2)==4'],
  ['Return the smaller of two signed integers.', 'if x > limit:\n    return x\nreturn limit', 'if x < limit:\n    return x\nreturn limit', 'assert repair(-1,3)==-1', 'assert repair(4,2)==2'],
  ['A finite cap is exclusive. A negative limit disables the cap.', 'return x < limit', 'return limit < 0 or x < limit', 'assert repair(3,-1)', 'assert not repair(3,3) and repair(2,3)'],
  ['Return the excess over a positive cap, or zero.', 'if x > limit:\n    return x\nreturn 0', 'if x > limit:\n    return x-limit\nreturn 0', 'assert repair(9,6)==3', 'assert repair(3,6)==0'],
  ['Return true if x lies within the inclusive symmetric limit.', 'return x <= limit', 'return -limit <= x <= limit', 'assert not repair(-9,5)', 'assert repair(-5,5) and not repair(6,5)'],
]);

family('defaults', 'train', 'opts, fallback', [
  ['Only a missing timeout uses fallback. Preserve zero.', 'return opts.get("timeout") or fallback', 'return opts.get("timeout",fallback)', 'assert repair({"timeout":0},9)==0', 'assert repair({},7)==7'],
  ['Missing or null port uses fallback. Preserve zero.', 'return opts.get("port",fallback)', 'v=opts.get("port")\nif v is None:\n    return fallback\nreturn v', 'assert repair({"port":None},8)==8', 'assert repair({"port":0},8)==0'],
  ['Prefer a present primary key over secondary, even if empty.', 'return opts.get("primary") or opts.get("secondary",fallback)', 'return opts.get("primary",opts.get("secondary",fallback))', 'assert repair({"primary":"","secondary":"b"},"c")==""', 'assert repair({"secondary":"b"},"c")=="b"'],
  ['A present enabled flag takes precedence over fallback.', 'return opts.get("enabled") or fallback', 'return opts.get("enabled",fallback)', 'assert repair({"enabled":False},True) is False', 'assert repair({},True) is True'],
  ['Read color without consuming it.', 'return opts.pop("color",fallback)', 'return opts.get("color",fallback)', 'd={"color":"red"}\nassert repair(d,"b")=="red" and d=={"color":"red"}', 'assert repair({},"b")=="b"'],
  ['Treat an empty string as a missing alias, but preserve explicit null.', 'return opts.get("alias",fallback)', 'v=opts.get("alias",fallback)\nif v=="":\n    return fallback\nreturn v', 'assert repair({"alias":""},"a")=="a"', 'assert repair({"alias":None},"a") is None'],
  ['Use the default object only for absent data. Return a shallow copy.', 'return opts.get("data",fallback)', 'return dict(opts.get("data",fallback))', 'd={}\nassert repair({},d) is not d', 'assert repair({"data":{"k":3}},{})=={"k":3}'],
  ['Return the configured count plus one. Missing count starts from fallback.', 'return opts.get("count",0)+1', 'return opts.get("count",fallback)+1', 'assert repair({},3)==4', 'assert repair({"count":0},3)==1'],
  ['For absent labels use fallback, preserve an explicit empty list.', 'return opts.get("labels") or fallback', 'return opts.get("labels",fallback)', 'assert repair({"labels":[]},[1])==[]', 'assert repair({},[1])==[1]'],
  ['Return whether the key named by fallback exists, even with null value.', 'return opts.get(fallback) is not None', 'return fallback in opts', 'assert repair({"x":None},"x")', 'assert not repair({},"x")'],
]);

family('validation', 'train', 'value', [
  ['Reject negative integers with ValueError. Allow zero.', 'if value <= 0:\n    raise ValueError()\nreturn value', 'if value < 0:\n    raise ValueError()\nreturn value', 'assert repair(0)==0', 'with pytest.raises(ValueError): repair(-1)'],
  ['Require a nonempty list, return its length.', 'return len(value)', 'if not value:\n    raise ValueError()\nreturn len(value)', 'with pytest.raises(ValueError): repair([])', 'assert repair([0])==1'],
  ['Raise ValueError for None, otherwise preserve even zero.', 'if not value:\n    raise ValueError()\nreturn value', 'if value is None:\n    raise ValueError()\nreturn value', 'assert repair(0)==0', 'with pytest.raises(ValueError): repair(None)'],
  ['Reject an integer outside inclusive percent range with ValueError.', 'if value>100:\n    raise ValueError()\nreturn value', 'if value<0 or value>100:\n    raise ValueError()\nreturn value', 'with pytest.raises(ValueError): repair(-1)', 'assert repair(100)==100 and repair(0)==0'],
  ['Require id key even if data is otherwise present. Raise ValueError when absent.', 'return value.get("id")', 'if "id" not in value:\n    raise ValueError()\nreturn value["id"]', 'with pytest.raises(ValueError): repair({"x":2})', 'assert repair({"id":0})==0'],
  ['Return true only for a single item.', 'return len(value)>0', 'return len(value)==1', 'assert not repair([1,2])', 'assert repair([1]) and not repair([])'],
  ['Return whether all integers are nonnegative, including the empty list.', 'return len(value)>0 and value[0]>=0', 'for x in value:\n    if x<0:\n        return False\nreturn True', 'assert not repair([1,-1])', 'assert repair([]) and repair([0,2])'],
  ['Require exactly two items, then return first. Raise ValueError otherwise.', 'return value[0]', 'if len(value)!=2:\n    raise ValueError()\nreturn value[0]', 'with pytest.raises(ValueError): repair([1])', 'assert repair([2,3])==2'],
  ['Return true only for explicitly approved status.', 'return value!="rejected"', 'return value=="approved"', 'assert not repair("unknown")', 'assert repair("approved") and not repair("rejected")'],
  ['Reject duplicate keys with ValueError and return count otherwise.', 'return len(value)', 'seen=[]\nfor x in value:\n    if x in seen:\n        raise ValueError()\n    seen.append(x)\nreturn len(value)', 'with pytest.raises(ValueError): repair([1,2,1])', 'assert repair([0,2])==2'],
]);

family('mapping', 'train', 'state, changes', [
  ['Merge into a new mapping, changes win. Do not mutate state.', 'state.update(changes)\nreturn state', 'result=dict(state)\nresult.update(changes)\nreturn result', 's={"k":1}\nassert repair(s,{"k":2})=={"k":2} and s["k"]==1', 'assert repair({"x":1},{"y":2})=={"x":1,"y":2}'],
  ['Fill missing keys only. Mutate and return the same state.', 'state.update(changes)\nreturn state', 'for k in changes:\n    if k not in state:\n        state[k]=changes[k]\nreturn state', 'assert repair({"x":0},{"x":2})=={"x":0}', 's={}\nassert repair(s,{"k":2}) is s and s["k"]==2'],
  ['Apply only changes to existing keys in place.', 'state.update(changes)\nreturn state', 'for k in changes:\n    if k in state:\n        state[k]=changes[k]\nreturn state', 'assert repair({},{"k":1})=={}', 'assert repair({"a":1},{"a":2})=={"a":2}'],
  ['Apply non-null changes in place, including false.', 'state.update(changes)\nreturn state', 'for k,v in changes.items():\n    if v is not None:\n        state[k]=v\nreturn state', 'assert repair({"a":1},{"a":None})=={"a":1}', 'assert repair({},{"k":False})=={"k":False}'],
  ['Treat null changes as deletions; other entries replace values.', 'state.update(changes)\nreturn state', 'for k,v in changes.items():\n    if v is None:\n        state.pop(k,None)\n    else:\n        state[k]=v\nreturn state', 'assert repair({"a":1},{"a":None})=={}', 'assert repair({},{"x":0})=={"x":0}'],
  ['Add numeric deltas to prior values, defaulting to zero.', 'state.update(changes)\nreturn state', 'for k,v in changes.items():\n    state[k]=state.get(k,0)+v\nreturn state', 'assert repair({"n":2},{"n":-1})=={"n":1}', 'assert repair({},{"a":4})=={"a":4}'],
  ['Count changes differing from current state, including newly present nulls.', 'return len(changes)', 'n=0\nfor k,v in changes.items():\n    if k not in state or state[k]!=v:\n        n+=1\nreturn n', 'assert repair({"a":2},{"a":2})==0', 'assert repair({},{"b":None})==1'],
  ['Replace state contents entirely in place.', 'state.update(changes)\nreturn state', 'copy=dict(changes)\nstate.clear()\nstate.update(copy)\nreturn state', 'assert repair({"a":1},{"b":2})=={"b":2}', 's={"k":1}\nassert repair(s,s) is s and s=={"k":1}'],
  ['Return shared keys with their original values.', 'return dict(changes)', 'out={}\nfor k in state:\n    if k in changes:\n        out[k]=state[k]\nreturn out', 'assert repair({"a":1},{"a":2})=={"a":1}', 'assert repair({"a":1},{"b":1})=={}'],
  ['Remove listed keys from a copy, tolerate missing keys.', 'return state', 'out=dict(state)\nfor k in changes:\n    out.pop(k,None)\nreturn out', 'assert repair({"x":2},["x"])=={}', 's={"a":1}\nassert repair(s,["b"])==s and repair(s,[]) is not s'],
]);

family('sequences', 'train', 'items', [
  ['Remove duplicates retaining first occurrence order.', 'return items', 'out=[]\nfor x in items:\n    if x not in out:\n        out.append(x)\nreturn out', 'assert repair([3,2,3])==[3,2]', 'assert repair([])==[]'],
  ['Keep all non-null values including zero.', 'return items', 'out=[]\nfor x in items:\n    if x is not None:\n        out.append(x)\nreturn out', 'assert repair([None,0])==[0]', 'assert repair([False,1])==[False,1]'],
  ['Return the first item or None when empty.', 'return items[0]', 'if items:\n    return items[0]\nreturn None', 'assert repair([]) is None', 'assert repair([3,2])==3'],
  ['Return the last item or None when empty.', 'return items[0]', 'if items:\n    return items[-1]\nreturn None', 'assert repair([2,1])==1', 'assert repair([]) is None'],
  ['Reverse the sequence without mutating the input.', 'return items', 'out=[]\nfor x in items:\n    out=[x]+out\nreturn out', 's=[1,2]\nassert repair(s)==[2,1] and s==[1,2]', 'assert repair([])==[]'],
  ['Flatten one level, preserving duplicates.', 'return items', 'out=[]\nfor row in items:\n    out+=row\nreturn out', 'assert repair([[1],[1,2]])==[1,1,2]', 'assert repair([[]])==[]'],
  ['Drop adjacent duplicates only.', 'return items', 'out=[]\nfor x in items:\n    if not out or out[-1]!=x:\n        out.append(x)\nreturn out', 'assert repair([1,1,2,1])==[1,2,1]', 'assert repair([])==[]'],
  ['Return a new shallow list even for empty input.', 'return items', 'return items.copy()', 's=[]\nassert repair(s) is not s', 'v={}\nassert repair([v])[0] is v'],
  ['Stop before the first null item.', 'return items', 'out=[]\nfor x in items:\n    if x is None:\n        return out\n    out.append(x)\nreturn out', 'assert repair([1,None,2])==[1]', 'assert repair([0,1])==[0,1]'],
  ['Return true if there are duplicates anywhere.', 'return False', 'seen=[]\nfor x in items:\n    if x in seen:\n        return True\n    seen.append(x)\nreturn False', 'assert repair([1,3,1])', 'assert not repair([1,2])'],
]);

family('aggregation', 'train', 'items', [
  ['Sum signed values.', 'return len(items)', 'total=0\nfor v in items:\n    total+=v\nreturn total', 'assert repair([3,-3])==0', 'assert repair([])==0'],
  ['Count positive values.', 'return len(items)', 'n=0\nfor v in items:\n    if v>0:\n        n+=1\nreturn n', 'assert repair([0,-1,2])==1', 'assert repair([])==0'],
  ['Sum negative values only.', 'return 0', 'n=0\nfor v in items:\n    if v<0:\n        n+=v\nreturn n', 'assert repair([1,-3])==-3', 'assert repair([2,3])==0'],
  ['Count null entries only.', 'return len(items)', 'n=0\nfor v in items:\n    if v is None:\n        n+=1\nreturn n', 'assert repair([None,0])==1', 'assert repair([])==0'],
  ['Return occurrence counts for each key.', 'return {}', 'out={}\nfor k in items:\n    out[k]=out.get(k,0)+1\nreturn out', 'assert repair(["x","x"])=={"x":2}', 'assert repair([])=={}'],
  ['Return running totals.', 'return items', 'n=0\nout=[]\nfor v in items:\n    n+=v\n    out.append(n)\nreturn out', 'assert repair([2,-1,3])==[2,1,4]', 'assert repair([])==[]'],
  ['Return first position of each key.', 'return {}', 'out={}\ni=0\nfor k in items:\n    if k not in out:\n        out[k]=i\n    i+=1\nreturn out', 'assert repair(["x","y","x"])=={"x":0,"y":1}', 'assert repair([])=={}'],
  ['Return last position of each key.', 'return {}', 'out={}\ni=0\nfor k in items:\n    out[k]=i\n    i+=1\nreturn out', 'assert repair(["x","y","x"])=={"x":2,"y":1}', 'assert repair([])=={}'],
  ['Sum absolute values.', 'return 0', 'n=0\nfor x in items:\n    if x<0:\n        n-=x\n    else:\n        n+=x\nreturn n', 'assert repair([-1,3])==4', 'assert repair([])==0'],
  ['Count transitions between consecutive distinct values.', 'return len(items)', 'n=0\ni=0\nfor x in items:\n    if i and x!=items[i-1]:\n        n+=1\n    i+=1\nreturn n', 'assert repair([2,2,1])==1', 'assert repair([])==0'],
]);

family('cache', 'dev', 'cache, key, value', [
  ['Use stored value including zero, otherwise populate and return value.', 'return cache.get(key) or value', 'if key not in cache:\n    cache[key]=value\nreturn cache[key]', 'assert repair({"a":0},"a",2)==0', 's={}\nassert repair(s,"x",7)==7 and s["x"]==7'],
  ['Evict key, returning fallback if absent.', 'return cache.get(key,value)', 'return cache.pop(key,value)', 's={"a":1}\nassert repair(s,"a",2)==1 and not s', 'assert repair({},"x",3)==3'],
  ['Refresh only an existing key and return whether refreshed.', 'cache[key]=value\nreturn True', 'if key not in cache:\n    return False\ncache[key]=value\nreturn True', 's={}\nassert not repair(s,"x",2) and not s', 's={"x":1}\nassert repair(s,"x",2) and s["x"]==2'],
  ['Invalidate only if cached value equals value.', 'cache.pop(key,None)', 'if key in cache and cache[key]==value:\n    cache.pop(key)', 's={"a":1}\nrepair(s,"a",2)\nassert s=={"a":1}', 's={"a":2}\nrepair(s,"a",2)\nassert not s'],
  ['Return prior value when replacing one key. Return None for new entries.', 'cache[key]=value\nreturn value', 'prior=cache.get(key)\ncache[key]=value\nreturn prior', 'assert repair({"a":1},"a",2)==1', 's={}\nassert repair(s,"k",4) is None and s["k"]==4'],
  ['Update integer cache only if greater or absent.', 'cache[key]=value', 'if key not in cache or value>cache[key]:\n    cache[key]=value', 's={"x":5}\nrepair(s,"x",2)\nassert s["x"]==5', 's={}\nrepair(s,"k",-1)\nassert s["k"]==-1'],
  ['Increment the cached counter by value and return the new count.', 'cache[key]=value\nreturn value', 'cache[key]=cache.get(key,0)+value\nreturn cache[key]', 'assert repair({"x":3},"x",2)==5', 'assert repair({},"a",1)==1'],
  ['Read with fallback without caching a miss.', 'cache[key]=value\nreturn value', 'return cache.get(key,value)', 's={}\nassert repair(s,"x",1)==1 and not s', 'assert repair({"x":3},"x",2)==3'],
  ['Store a shallow copy of value under key.', 'cache[key]=value', 'cache[key]=dict(value)', 's={}\nv={"x":2}\nrepair(s,"k",v)\nassert s["k"]==v and s["k"] is not v', 's={"a":1}\nrepair(s,"b",{})\nassert s["a"]==1'],
  ['Remove all other keys, keep only key with new value.', 'cache[key]=value', 'cache.clear()\ncache[key]=value', 's={"a":1}\nrepair(s,"b",2)\nassert s=={"b":2}', 's={}\nrepair(s,"a",None)\nassert s=={"a":None}'],
]);

family('exception', 'dev', 'value, send', [
  ['Return the callback result, propagate its OSError.', 'try:\n    return send(value)\nexcept OSError:\n    return None', 'return send(value)', 'with pytest.raises(OSError): repair(1,lambda x: (_ for _ in ()).throw(OSError()))', 'assert repair(2,lambda x:x+1)==3'],
  ['Translate OSError to ValueError.', 'return send(value)', 'try:\n    return send(value)\nexcept OSError:\n    raise ValueError()', 'with pytest.raises(ValueError): repair(1,lambda x: (_ for _ in ()).throw(OSError()))', 'assert repair(3,lambda x:x)==3'],
  ['On OSError return False, else True.', 'send(value)\nreturn True', 'try:\n    send(value)\n    return True\nexcept OSError:\n    return False', 'assert repair(1,lambda x: (_ for _ in ()).throw(OSError())) is False', 'assert repair(0,lambda x:None) is True'],
  ['Retry OSError once, returning the result.', 'return send(value)', 'try:\n    return send(value)\nexcept OSError:\n    return send(value)', 'calls=[]\ndef f(x):\n    calls.append(x)\n    if len(calls)==1: raise OSError()\n    return 3\nassert repair(2,f)==3 and calls==[2,2]', 'calls=[]\nrepair(1,calls.append)\nassert calls==[1]'],
  ['Reject null before sending. Raise ValueError.', 'return send(value)', 'if value is None:\n    raise ValueError()\nreturn send(value)', 'calls=[]\nwith pytest.raises(ValueError): repair(None,calls.append)\nassert calls==[]', 'assert repair(0,lambda x:x)==0'],
  ['On ValueError return the original value.', 'return send(value)', 'try:\n    return send(value)\nexcept ValueError:\n    return value', 'assert repair(7,lambda x: (_ for _ in ()).throw(ValueError()))==7', 'assert repair(3,lambda x:x+1)==4'],
  ['Reject a null callback result with ValueError.', 'return send(value)', 'result=send(value)\nif result is None:\n    raise ValueError()\nreturn result', 'with pytest.raises(ValueError): repair(0,lambda x:None)', 'assert repair(1,lambda x:0)==0'],
  ['Convert ValueError to OSError and return successful result.', 'return send(value)', 'try:\n    return send(value)\nexcept ValueError:\n    raise OSError()', 'with pytest.raises(OSError): repair(2,lambda x: (_ for _ in ()).throw(ValueError()))', 'assert repair(2,lambda x:x)==2'],
  ['Reject negative input without sending. Zero is valid.', 'return send(value)', 'if value<0:\n    raise ValueError()\nreturn send(value)', 'with pytest.raises(ValueError): repair(-2,lambda x:1)', 'assert repair(0,lambda x:x)==0'],
  ['On OSError re-raise the identical exception object.', 'try:\n    return send(value)\nexcept OSError:\n    raise OSError()', 'return send(value)', 'e=OSError()\nwith pytest.raises(OSError) as got: repair(1,lambda x: (_ for _ in ()).throw(e))\nassert got.value is e', 'assert repair(1,lambda x:4)==4'],
]);

family('ordering', 'test', 'state, key, send', [
  ['Acknowledge only after send returns. Propagate errors.', 'state[key]=True\nsend(key)', 'send(key)\nstate[key]=True', 'with pytest.raises(OSError): repair(s:={},1,lambda x: (_ for _ in ()).throw(OSError()))\nassert s=={}', 's={}\nrepair(s,1,lambda x:3)\nassert s=={1:True}'],
  ['Persist intent before sending, including on failure.', 'send(key)\nstate[key]="pending"', 'state[key]="pending"\nsend(key)', 'with pytest.raises(OSError): repair(s:={},1,lambda x: (_ for _ in ()).throw(OSError()))\nassert s=={1:"pending"}', 's={}\nrepair(s,1,lambda x:None)\nassert s[1]=="pending"'],
  ['Save the actual receipt after sending.', 'send(key)\nstate[key]=True', 'state[key]=send(key)', 's={}\nrepair(s,1,lambda x:7)\nassert s[1]==7', 's={}\nrepair(s,1,lambda x:None)\nassert s=={1:None}'],
  ['Notify with the old value before removing the entry.', 'state.pop(key,None)\nsend(state.get(key))', 'send(state.get(key))\nstate.pop(key,None)', 's={1:4}\na=[]\nrepair(s,1,a.append)\nassert a==[4] and not s', 'a=[]\nrepair({},2,a.append)\nassert a==[None]'],
  ['Clear the pending flag before invoking the callback, even on failure.', 'send(key)\nstate.pop(key,None)', 'state.pop(key,None)\nsend(key)', 's={1:1}\na=[]\nrepair(s,1,lambda x:a.append(dict(s)))\nassert a==[{}]', 's={2:1}\nrepair(s,1,lambda x:0)\nassert s=={2:1}'],
  ['Emit the entire mapping including the newly inserted value of 1.', 'send(dict(state))\nstate[key]=1', 'state[key]=1\nsend(dict(state))', 'a=[]\nrepair({},1,a.append)\nassert a==[{1:1}]', 's={}\na=[]\nrepair(s,2,a.append)\nassert a[0] is not s'],
  ['Temporarily mark the key busy during send. Remove it on success.', 'send(key)\nstate[key]="busy"', 'state[key]="busy"\nsend(key)\nstate.pop(key)', 'a=[]\ns={}\nrepair(s,1,lambda x:a.append(s.get(x)))\nassert a==["busy"]', 's={}\nrepair(s,1,lambda x:2)\nassert not s'],
  ['Send a copy of the prior state, then add the key with value zero.', 'state[key]=0\nsend(dict(state))', 'send(dict(state))\nstate[key]=0', 's={}\na=[]\nrepair(s,1,a.append)\nassert a==[{}]', 's={}\nrepair(s,2,lambda x:0)\nassert s=={2:0}'],
  ['Record the attempt count before the callback.', 'send(key)\nstate[key]=state.get(key,0)+1', 'state[key]=state.get(key,0)+1\nsend(key)', 's={1:2}\na=[]\nrepair(s,1,lambda x:a.append(s[x]))\nassert a==[3]', 's={}\nrepair(s,1,lambda x:0)\nassert s=={1:1}'],
  ['Persist success only when send returns a truthy value.', 'send(key)\nstate[key]=True', 'if send(key):\n    state[key]=True', 's={}\nrepair(s,1,lambda x:False)\nassert not s', 's={}\nrepair(s,1,lambda x:True)\nassert s[1]'],
]);

family('idempotence', 'test', 'state, keys, send', [
  ['Skip keys already present, mark each sent key true.', 'for k in keys:\n    send(k)\n    state[k]=True', 'for k in keys:\n    if k not in state:\n        send(k)\n        state[k]=True', 'a=[]\nrepair({1:True},[1],a.append)\nassert not a', 'a=[]\nrepair({},[2,2],a.append)\nassert a==[2]'],
  ['Send unique keys once per batch, ignoring prior state.', 'for k in keys:\n    send(k)', 'seen=[]\nfor k in keys:\n    if k not in seen:\n        seen.append(k)\n        send(k)', 'a=[]\nrepair({},[1,1],a.append)\nassert a==[1]', 'a=[]\nrepair({1:1},[1],a.append)\nassert a==[1]'],
  ['Only send and mark keys with an explicit false status.', 'for k in keys:\n    if not state.get(k):\n        send(k)', 'for k in keys:\n    if state.get(k) is False:\n        send(k)\n        state[k]=True', 'a=[]\nrepair({},[1],a.append)\nassert a==[]', 's={1:False}\na=[]\nrepair(s,[1,1],a.append)\nassert a==[1] and s[1]'],
  ['Cache each callback result, return result for every input including repeats.', 'out=[]\nfor k in keys:\n    out.append(send(k))\nreturn out', 'out=[]\nfor k in keys:\n    if k not in state:\n        state[k]=send(k)\n    out.append(state[k])\nreturn out', 'a=[]\nassert repair({},[1,1],a.append)==[None,None] and a==[1]', 'assert repair({1:0},[1],lambda x:9)==[0]'],
  ['Skip completed truthy keys. Count new successes and mark them true.', 'return len(keys)', 'n=0\nfor k in keys:\n    if not state.get(k):\n        send(k)\n        state[k]=True\n        n+=1\nreturn n', 'assert repair({1:True},[1],lambda x:1)==0', 's={}\nassert repair(s,[2,2],lambda x:1)==1 and s[2]'],
  ['Skip null keys only. Send all other occurrences.', 'for k in keys:\n    send(k)', 'for k in keys:\n    if k is not None:\n        send(k)', 'a=[]\nrepair({},[None,0],a.append)\nassert a==[0]', 'a=[]\nrepair({},[1,1],a.append)\nassert a==[1,1]'],
  ['Replay each key present in state at most once, remove after successful send.', 'for k in keys:\n    if k in state:\n        send(k)', 'for k in keys:\n    if k in state:\n        send(k)\n        state.pop(k)', 's={1:1}\na=[]\nrepair(s,[1,1],a.append)\nassert a==[1] and not s', 'a=[]\nrepair({},[1],a.append)\nassert not a'],
  ['Return only new keys in order and mark them after successful send.', 'return keys', 'out=[]\nfor k in keys:\n    if k not in state:\n        send(k)\n        state[k]=True\n        out.append(k)\nreturn out', 'assert repair({1:1},[1,2],lambda x:1)==[2]', 's={}\nassert repair(s,[2,2],lambda x:1)==[2] and s[2]'],
  ['Send the first unseen key only, store true and return it, otherwise None.', 'return keys[0]', 'for k in keys:\n    if k not in state:\n        send(k)\n        state[k]=True\n        return k\nreturn None', 's={1:1}\nassert repair(s,[1,2],lambda x:1)==2 and s[2]', 'assert repair({},[],lambda x:1) is None'],
  ['Skip only keys present in the original state. Allow repeats among new keys.', 'for k in keys:\n    if k not in state:\n        send(k)\n        state[k]=True', 'prior=dict(state)\nfor k in keys:\n    if k not in prior:\n        send(k)\n        state[k]=True', 'a=[]\nrepair({},[1,1],a.append)\nassert a==[1,1]', 's={2:1}\na=[]\nrepair(s,[2,3],a.append)\nassert a==[3] and s[3]'],
]);

export const repairCorpus: readonly RepairCase[] = cases;
