const fs = require('fs');
const path = require('path');

//location where file will stored
const uploadsDir = path.join(__dirname, '..', 'uploads');

// create the uploads folder if not exists
if (!fs.existsSync(uploadsDir)) {
    fs.mkdirSync(uploadsDir, {recursive: true})
}

// Save file to local stoarge
function saveFile(file){
    const filePath = path.join(uploadsDir, file.filename);

    fs.copyFileSync(file.path, filePath);
    return filePath;
}

// get a path of stored file
function getFilePath(filename){
    return path.join(uploadsDir, filename);
}

// Delete a stored file
function deleteFile(filename){
    const filePath = getrFilePath(filename);

    if(fs.existsSync(filePath)){
        fs.unlinkSync(filePath);
        return true;
    }
    return false;
}

module.exports = { saveFile, getFilePath, deleteFile };

