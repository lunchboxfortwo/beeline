// The app's own Babel setup, so the fixture compiles the sources as the app does.
const app=require('../../../babel.config.js');
module.exports=function(api){
  const config=app(api);
  const root=require('path').resolve(__dirname,'../../..');
  return {...config,plugins:config.plugins.map(plugin=>typeof plugin==='string'&&plugin.startsWith('./')?require.resolve(plugin,{paths:[root]}):plugin)};
};
