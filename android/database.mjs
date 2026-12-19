// D1 subset used by sites/. Serialize transactions, including the durable IndexedDB commit.
export function adapter(sql, persist) {
  sql.run("PRAGMA foreign_keys=ON");
  let tail=Promise.resolve(), failed=false;
  function execute(statements) {
    const action=tail.then(async()=>{
      if(failed) throw new Error("Reopen Revision to recover local storage");
      let changed=false;
      sql.run("BEGIN");
      let results;
      try {
        results=statements.map(({query,values})=>{
          const statement=sql.prepare(query), rows=[];
          try {
            statement.bind(values);
            while(statement.step()) rows.push(statement.getAsObject());
          } finally { statement.free(); }
          const changes=/^\s*SELECT/i.test(query)?0:sql.getRowsModified();
          changed ||= changes>0;
          return {results:rows,meta:{changes}};
        });
        sql.run("COMMIT");
      } catch(error) {
        sql.run("ROLLBACK");
        throw error;
      }
      if(changed) {
        try {
          await persist(sql.export());
          sql.run("PRAGMA foreign_keys=ON");
        } catch(error) {
          failed=true;
          throw error;
        }
      }
      return results;
    });
    tail=action.catch(()=>{});
    return action;
  }
  return {
    batch:execute,
    prepare(query) {
      return {bind(...values) {
        return {query,values,
          async all(){return (await execute([this]))[0];},
          async first(){return (await this.all()).results[0]??null;},
          run(){return this.all();}
        };
      }};
    }
  };
}

export async function openDatabase(SQL,schema) {
  const db=await new Promise((resolve,reject)=>{
    const req=indexedDB.open("revision",1);
    req.onupgradeneeded=()=>req.result.createObjectStore("app");
    req.onerror=()=>reject(req.error);
    req.onsuccess=()=>resolve(req.result);
  });
  function storage(bytes) {
    return new Promise((resolve,reject)=>{
      const tx=db.transaction("app",bytes?"readwrite":"readonly");
      const store=tx.objectStore("app");
      const req=bytes?store.put(bytes,"sqlite"):store.get("sqlite");
      tx.oncomplete=()=>resolve(req.result);
      tx.onabort=()=>reject(tx.error);
    });
  }
  const bytes=await storage();
  const sql=new SQL.Database(bytes);
  if(!bytes) sql.run(schema);
  // There is only one activity. Leases from a killed WebView have no live owner.
  sql.run("UPDATE workspace_job SET lease_until=0,lease_key=NULL WHERE status='running'");
  return adapter(sql,storage);
}
