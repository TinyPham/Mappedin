// Installed only by the isolated staging host.
export function registerStagingLegacyQr(app) {
    app.get(['/','/index.html','/main/html/index.html'],(req,res,next)=>{
        const {location,releaseId,historyRevision}=req.query;
        if (location===undefined) return next();
        res.setHeader('Cache-Control','no-store');
        if (typeof location!=='string'||!location.trim()||location.length>100||/[\u0000-\u001f\u007f]/.test(location)) {
            return res.status(400).type('text').send('Mappedin ID trong liên kết không hợp lệ.');
        }
        if (releaseId!==undefined&&(typeof releaseId!=='string'||
            !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(releaseId))) {
            return res.status(400).type('text').send('Release ID trong liên kết không hợp lệ.');
        }
        if (historyRevision!==undefined&&(!releaseId||typeof historyRevision!=='string'||
            !/^(?:0|[1-9][0-9]?|100)$/.test(historyRevision))) {
            return res.status(400).type('text').send('Revision lịch sử cần Release ID và revision hợp lệ.');
        }
        const query=new URLSearchParams({location});
        if(releaseId)query.set('releaseId',releaseId.toLowerCase());
        if(historyRevision!==undefined)query.set('historyRevision',historyRevision);
        return res.redirect(303,'/admin/releases?'+query);
    });
}
