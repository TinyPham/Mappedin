import {id,invalid,locale,PortalError,validateProfile,type Profile} from './model';

type CsvRow={line:number;cells:string[]};
export type PlaceImportRow={line:number;placeId:string|null;patch:Profile};
const regularColumns=new Set(['place_id','type','phone','website','synonyms','codes','active']);
const contentColumn=/^(name|description)_([a-z]{2,3}(?:-[a-z]{2})?)$/;
const maxRows=100;

function readCsv(input:string):CsvRow[] {
    const rows:CsvRow[]=[];
    let cells:string[]=[],value='',line=1,start=1,quoted=false,closed=false;
    function field(){cells.push(value);value='';closed=false;}
    function row(){
        field();
        if(cells.some(cell=>cell.trim())) rows.push({line:start,cells});
        if(rows.length>maxRows+1) invalid(`Mỗi tệp được nhập tối đa ${maxRows} dòng dữ liệu.`);
        cells=[];start=line+1;
    }
    for(let offset=0;offset<input.length;offset++) {
        const char=input[offset];
        if(quoted) {
            if(char==='"') {
                if(input[offset+1]==='"') {value+='"';offset++;}
                else {quoted=false;closed=true;}
            } else if(char==='\r'||char==='\n') {
                if(char==='\r'&&input[offset+1]==='\n') offset++;
                value+='\n';line++;
            } else value+=char;
            continue;
        }
        if(char===',') {field();continue;}
        if(char==='\r'||char==='\n') {
            if(char==='\r'&&input[offset+1]==='\n') offset++;
            row();line++;continue;
        }
        if(closed||char==='"'&&value) invalid(`Dòng ${line} có dấu nháy CSV sai vị trí.`);
        if(char==='"') quoted=true;
        else value+=char;
    }
    if(quoted) invalid(`Dòng ${start} có ô CSV chưa đóng dấu nháy.`);
    if(value||closed||cells.length) row();
    return rows;
}

export function parsePlaceImport(input:unknown):PlaceImportRow[] {
    if(typeof input!=='string'||!input.trim()||Buffer.byteLength(input,'utf8')>512*1024||input.includes('\0'))
        invalid('Chọn tệp CSV UTF-8 hợp lệ, dung lượng tối đa 512 KiB.');
    const [header,...rows]=readCsv(input.replace(/^\uFEFF/,''));
    if(!header||!rows.length) invalid('CSV cần có tiêu đề và ít nhất một dòng dữ liệu.');
    const columns=header.cells.map(cell=>{
        const key=cell.trim().toLowerCase(), match=contentColumn.exec(key);
        if(match) return `${match[1]}_${locale(match[2])}`;
        if(!regularColumns.has(key)) invalid(`Cột CSV không được hỗ trợ: ${key.slice(0,80)}.`);
        return key;
    });
    if(!columns.includes('place_id')||new Set(columns).size!==columns.length) invalid('CSV cần cột place_id và các tên cột duy nhất.');
    const seen=new Set<string>();
    return rows.map(({line,cells})=>{
        try {
            if(cells.length!==columns.length) invalid('Số ô khác số cột tiêu đề.');
            const rawId=cells[columns.indexOf('place_id')].trim(), placeId=rawId?id(rawId):null;
            if(placeId&&seen.has(placeId)) invalid('Place ID được lặp lại trong tệp.');
            if(placeId) seen.add(placeId);
            const raw:Record<string,unknown>={};
            for(const [index,column] of columns.entries()) {
                const value=cells[index].trim();
                if(!value||column==='place_id') continue;
                const clear=value==='#CLEAR', match=contentColumn.exec(column);
                if(match) {
                    const section=match[1]==='name'?'names':'descriptions';
                    raw[section]={...raw[section] as object,[match[2]]:clear?null:value};
                } else if(column==='synonyms'||column==='codes') raw[column]=clear?[]:value.split('|').map(x=>x.trim()).filter(Boolean);
                else if(column==='active') {
                    if(!['true','false'].includes(value.toLowerCase())) invalid('active dùng true hoặc false.');
                    raw.active=value.toLowerCase()==='true';
                } else raw[column]=clear?null:value;
            }
            if(!Object.keys(raw).length) invalid('Dòng không có nội dung thay đổi.');
            return {line,placeId,patch:validateProfile(raw)};
        } catch(error) {
            if(error instanceof PortalError) throw new PortalError(400,'CSV_ROW_INVALID',`Dòng ${line}. ${error.message}`);
            throw error;
        }
    });
}
