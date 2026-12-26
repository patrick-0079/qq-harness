import https from 'node:https';
import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { Readable } from 'node:stream';

const denied = new BlockList();
for (const [ip, prefix] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]]) denied.addSubnet(ip, prefix, 'ipv4');
for (const [ip, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16]]) denied.addSubnet(ip, prefix, 'ipv6');

export function isPublicAddress(address) {
  const family = isIP(address);
  if (family === 4) return !denied.check(address, 'ipv4');
  return family === 6 && /^[23]/.test(address) && !denied.check(address, 'ipv6');
}

function publicLookup(hostname, options, callback) {
  lookup(hostname, { all: true }).then(addresses => {
    if (!addresses.length || addresses.some(item => !isPublicAddress(item.address))) throw Error('媒体地址必须解析到公网 IP');
    const selected = options.family ? addresses.filter(item => item.family === options.family) : addresses;
    if (!selected.length) throw Error('媒体地址无法解析');
    if (options.all) callback(null, selected); else callback(null, selected[0].address, selected[0].family);
  }).catch(error => callback(error));
}

export async function fetchPublicMedia(value, { signal, proxyUrl, transport }, redirects = 0) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password) throw Error('媒体下载仅支持无用户信息的 HTTPS 地址');
  const literal = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(literal) && !isPublicAddress(literal)) throw Error('不能从内网地址下载媒体');
  if(proxyUrl) {
    const addresses=isIP(literal)?[{address:literal}]:await lookup(literal,{all:true});
    if(!addresses.length||addresses.some(a=>!isPublicAddress(a.address)))throw Error('媒体地址必须解析到公网 IP');
    const selected=addresses.find(a=>isIP(a.address)===4)??addresses[0];
    const response=await transport.pinnedMedia(url,selected.address,{signal,proxyUrl});
    if([301,302,303,307,308].includes(response.status)){
      await response.body?.cancel();if(redirects>=4||!response.headers.get('location'))throw Error('媒体下载重定向无效');
      return fetchPublicMedia(new URL(response.headers.get('location'),url).href,{signal,proxyUrl,transport},redirects+1);
    }
    return response;
  }
  const response = await new Promise((resolve, reject) => {
    const request = https.get(url, { signal, lookup: publicLookup, headers: { 'User-Agent': 'ImageConsole/1.1' } }, resolve);
    request.on('error', reject);
  });
  if ([301, 302, 303, 307, 308].includes(response.statusCode)) {
    response.destroy();
    if (redirects >= 4 || !response.headers.location) throw Error('媒体下载重定向过多或地址无效');
    return fetchPublicMedia(new URL(response.headers.location, url).href, { signal }, redirects + 1);
  }
  return new Response(Readable.toWeb(response), { status: response.statusCode, headers: response.headers });
}
