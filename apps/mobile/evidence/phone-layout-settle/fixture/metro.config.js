// Expo Router fixture for the phone layout settle proof. It renders the
// production components from this checkout's apps/mobile/sources and swaps
// only the modules in `stubs` (no sign-in, no server, no socket).
const path=require('path');const {getDefaultConfig}=require('expo/metro-config');
const config=getDefaultConfig(__dirname);const mobile=path.resolve(__dirname,'../../..');const root=path.resolve(mobile,'../..');
config.cacheVersion=(config.cacheVersion||'')+'-settle-proof-'+mobile;
// A checkout of another commit may link its node_modules to this one; Metro needs the real paths.
const real=dir=>require('fs').realpathSync(dir);
const modules=[real(path.join(mobile,'node_modules')),real(path.join(root,'node_modules'))];
const packages=path.dirname(real(path.join(root,'node_modules','@beeline','nostr')));
config.watchFolders=[...new Set([mobile,path.join(root,'packages'),packages,...modules])];
config.resolver.nodeModulesPaths=modules;
config.resolver.blockList=[/phone-layout-settle\/fixture\/web-.*/];
const stubs={'auth/buzz-identity-storage':'identity','sync/transport/monolith-operation':'transport','sync/transport/live-connection':'live',
 'buzz/surface-storage':'storage','buzz/community-storage':'community','buzz/use-active-community':'active-community',
 'buzz/use-shared-surface':'shared-surface','buzz/work-board-store':'work-board'};
config.resolver.resolveRequest=(context,name,platform)=>{
 if(name==='react-native-mmkv') return {type:'sourceFile',filePath:path.join(__dirname,'stubs/mmkv.ts')};
 let key=name.startsWith('@/')?name.slice(2):null;
 if(!key&&name.startsWith('.')){const abs=path.resolve(path.dirname(context.originModulePath),name);
  if(abs.startsWith(path.join(mobile,'sources')+'/'))key=path.relative(path.join(mobile,'sources'),abs).replace(/\\/g,'/').replace(/\.(tsx?|jsx?)$/,'');}
 if(key&&stubs[key])return {type:'sourceFile',filePath:path.join(__dirname,'stubs',stubs[key]+'.ts')};
 if(key)return context.resolveRequest(context,path.join(mobile,'sources',key),platform);
 return context.resolveRequest(context,name,platform);
};module.exports=config;
