// No live socket: never connected, and every subscription is a no-op.
const connection=new Proxy({},{get:(_target,name)=>name==='commandState'?()=>({generation:0,ready:false})
  :name==='register'?async()=>()=>{}:()=>()=>{}});
export const sharedLiveConnection=()=>connection;
