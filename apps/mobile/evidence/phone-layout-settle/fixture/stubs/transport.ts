// Every phone operation fails as a refused read after a network-like delay,
// so an artifact preview shows its loading frame first, then its failure.
export async function monolithPhoneOperation(name){
 await new Promise(resolve=>setTimeout(resolve,700));
 throw new Error('Access denied');
}
