'use strict';
function turnLevel(elapsed){return ((elapsed%640)+640)%640<320?100:1}
function dim(rgb,level){return rgb.map(v=>Math.round(v*level/100))}
function doorSample(raw){const fields={statusDoorSwitchDRD:'frontLeft',statusDoorSwitchPSD:'frontRight',statusDoorSwitchDRDR:'rearLeft',statusDoorSwitchPSDR:'rearRight'};let out={};function visit(o,d){if(!o||typeof o!=='object'||d>4)return;Object.keys(o).forEach(k=>{const v=o[k];if(fields[k])out[fields[k]]=v===1||v===true||(typeof v==='string'&&/_IST_OFFEN$/.test(v));else if(v&&typeof v==='object')visit(v,d+1);});}visit(raw,0);return Object.keys(out).length?out:null}
function pdcActive(raw){const v=raw&&raw.qualifierFunctionPDC;return v===160||v===162}
module.exports={turnLevel,dim,doorSample,pdcActive};
