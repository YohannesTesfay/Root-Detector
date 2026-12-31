const assert = require('assert')
const fs = require('fs')
const vm = require('vm')
const JSZip = require('../../base/frontend/thirdparty/jszip.min.js')
const context = {
    JSZip, Blob, TextDecoder, TextEncoder, GLOBAL: {files: {}},
    RootSecurity: {limits: {max_upload_bytes: 256 * 1024 * 1024}},
    file_basename: name => name.split('/').pop(),
    remove_file_extension: name => name.replace(/\.[^.]*$/, ''),
}
vm.createContext(context)
for(const src of ['base/frontend/base/file_input.js', 'frontend/roots/detection_archive.js', 'frontend/roots/file_input.js']){
    vm.runInContext(fs.readFileSync(src, 'utf8'), context)
}

async function fixture(count, edit=()=>{}){
    const zip = new JSZip()
    const names = Array.from({length: count}, (_, i) => 'Tube' + i + '.tiff')
    for(const name of names){
        for(const suffix of ['.segmentation.png', '.skeleton.png'])
            zip.file(name + '/' + name + suffix, name + suffix, {createFolders:false})
        zip.file(name + '/statistics.csv', 'stats', {createFolders:false})
    }
    zip.file('statistics.csv', 'stats')
    edit(zip, names)
    zip.file('detection-results-manifest.json', JSON.stringify({
        schema: 1, processed_image_count: count, image_names: names,
    }))
    return zip.generateAsync({type:'nodebuffer', compression:'STORE'})
}

async function main(){
    const read = bytes => context.RootsFileInput.collect_results_from_zipfile(new Blob([bytes]))
    context.GLOBAL.files = {'Tube0.tiff': {}, 'Tube1723.tiff': {}, 'Tube0.jpg': {}}
    for(const count of [333, 1724]){
        const bytes = await fixture(count)
        const blob = new Blob([bytes])
        // Reading the whole file would make the large-archive path unusable.
        const reads = []
        const file = {size: blob.size, slice(start, end){
            reads.push([start, end])
            assert(end - start < blob.size)
            return blob.slice(start, end)
        }}
        const selected = await context.RootsFileInput.collect_results_from_zipfile(file)
        assert.deepStrictEqual(Object.keys(selected), count === 333 ? ['Tube0.tiff'] : ['Tube0.tiff', 'Tube1723.tiff'])
        assert(reads.length <= 5, 'Selection must only read the index and manifest')
        for(const [name, entries] of Object.entries(selected)){
            assert.equal(entries.length, 1)
            assert.equal(await (await entries[0].async('blob')).text(), name + '.segmentation.png')
        }
        bytes[bytes.indexOf('Tube0.tiff.segmentation.png', 60)] ^= 1
        await assert.rejects((await read(bytes))['Tube0.tiff'][0].async('blob'), /damaged|corrupt/i)
    }
    for(const edit of [
        (zip, names) => {names[1] = names[0]},
        zip => zip.remove('Tube2.tiff/statistics.csv'),
        zip => zip.file('../outside.png', 'invalid', {createFolders:false}),
        zip => zip.file('nested.zip', 'invalid'),
        zip => zip.file('preparation-manifest.json', '{}'),
        zip => zip.file('Tube3.tiff/Tube3.tiff.skeleton.png', 'compress', {compression:'DEFLATE', createFolders:false}),
    ]){
        await assert.rejects(read(await fixture(335, edit)), /ZIP|archive/i)
    }
    context.RootSecurity.limits.max_upload_bytes = 16
    await assert.rejects(read(await fixture(333)), /limit/i)
    console.log('Large detection ZIP selection and integrity checks passed.')
}
main().catch(error => {console.error(error); process.exitCode = 1})
