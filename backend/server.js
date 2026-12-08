const path = require('path');
require("dotenv").config({ path: path.join(__dirname, '.env') });

const express = require('express');
const cors = require('cors');
const fileRoutes = require('./routes/fileRoutes')
require('./database')

const app = express();
const PORT = 5000;

app.use(cors());
app.use(express.json());

app.get('/', (req, res) => {
    res.json({
        message: 'Hello from the backend!',
    })
})

app.use('/api/files', fileRoutes)

app.listen(PORT, () => {
    console.log(`Server is running on http://localhost:${PORT}`);
});